import { join as joinPath } from 'node:path';
import { existsSync } from 'node:fs';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecsPatterns from 'aws-cdk-lib/aws-ecs-patterns';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import * as s3 from 'aws-cdk-lib/aws-s3';

/**
 * How the gateway is reached.
 *  - 'public' (Option 1): internet-facing load balancer in the public subnets; tasks in the public subnets with public
 *    IPs and no NAT gateway; WAF on. Claude Desktop works without a VPN. Claude Code's /login refuses the gateway,
 *    because it accepts only a gateway on private addresses.
 *  - 'internal' (Option 2): internal load balancer and tasks in the private subnets, no public IPs; one NAT gateway for
 *    the identity provider and the public images; WAF off unless `waf` is true. Users need a private network path to
 *    the VPC (VPN, Direct Connect, Transit Gateway, peering).
 */
export type Connectivity = 'public' | 'internal';

/** The VPC range when the stack creates the VPC (gateway.yaml.template trusts it as the load balancer's range). */
export const VPC_CIDR = '10.30.0.0/16';
/** The Regions a US geo inference profile (us.anthropic.*) routes among: every us.anthropic.*
 * profile listed on 2026-11-16 used a subset of these three. The foundation-model grant names them instead of all Regions. */
export const US_PROFILE_REGIONS = ['us-east-1', 'us-east-2', 'us-west-2'];

export interface GatewayStackProps extends cdk.StackProps {
  /** The gateway's https origin, e.g. https://claude-gateway.example.com */
  readonly publicUrl?: string;
  /**
   * How the gateway is reached (see Connectivity). Required for pass 2, with no default: switching replaces the load
   * balancer, so a deployment must never change kind because a default did.
   */
  readonly connectivity?: Connectivity;
  /** ECR image tag (defaults to the pinned claude version). */
  readonly imageTag: string;
  /** ACM cert ARN for publicUrl's hostname — IMPORTED. Required for pass 2. */
  readonly certArn?: string;
  /** Route 53 hosted-zone name, e.g. example.com (holds the A-record). */
  readonly zoneName?: string;
  /** Route 53 hosted-zone id (optional; without it the stack looks up a PRIVATE zone named zoneName). */
  readonly zoneId?: string;
  /**
   * Source CIDRs admitted on 443 and 8443: the client or office ranges people's traffic arrives from over
   * Site-to-Site VPN or Direct Connect. 'public' may use 0.0.0.0/0 (the WAF then sits in front); 'internal' may not.
   */
  readonly ingressCidrs?: string[];
  /** One-CIDR form of ingressCidrs, for existing deployments. Ignored when ingressCidrs is set. */
  readonly ingressCidr?: string;
  /** AWS WAF in front of the load balancer. Default: on for connectivity 'public', off for 'internal'. */
  readonly waf?: boolean;
  /**
   * The existing VPC the gateway runs in: the usual case, a VPC your network already
   * reaches. Pass 2 needs exactly one of vpcId and createVpc.
   */
  readonly vpcId?: string;
  /** Create a new VPC (VPC_CIDR, two AZs) instead of using vpcId. */
  readonly createVpc?: boolean;
  /**
   * Create the interface + S3 VPC endpoints (default true). Set false ONLY when
   * reusing a VPC (`vpcId`) that ALREADY provides private egress to Bedrock,
   * Secrets Manager, ECR, CloudWatch Logs/Monitoring, and S3 — otherwise the
   * gateway loses its "AWS traffic never touches the internet" posture. AWS
   * permits only one private-DNS-enabled interface endpoint per service per VPC,
   * so recreating endpoints a reused VPC already has fails the deploy; this flag
   * is the opt-out for that case.
   */
  readonly createVpcEndpoints?: boolean;
  /**
   * Name prefix for the stack's named resources (ECR repo, cluster, service,
   * secrets, log group). Mirrors setup.sh's PROJECT. Defaults to 'claude-gateway'.
   * deploy.sh passes this through from the .env GATEWAY_NAME.
   */
  readonly gatewayName?: string;
  /**
   * Region of the Bedrock endpoint the gateway calls — used for the upstream and
   * for scoping the inference-profile IAM ARN. Defaults to the stack's own region.
   * The gateway uses US geo cross-region inference profiles (us.anthropic.*), so this must be a
   * US Region that offers them (us-east-1, us-east-2 or us-west-2).
   */
  readonly bedrockRegion?: string;
  /** false = pass 1 (ECR repo only); true = pass 2 (full stack incl. service). */
  readonly imageReady: boolean;
  /**
   * PEM file with the CA that signs admin API client certificates (the console's). Becomes the trust store of the
   * mutual-TLS listener on 8443; only /v1/organizations/* is served there. Default cdk/mtls/admin-ca.pem (created
   * by setup.sh Phase 4 / README "Admin API over mutual TLS"). The CA key never enters the stack.
   */
  readonly adminCaFile?: string;
  /**
   * true keeps /v1/organizations/* answering on 443 as well (no client certificate). Migration aid only: deploy the
   * gateway with it once so the console can switch to 8443 without a gap, then deploy again without it. Default false:
   * 443 answers 403 on admin paths.
   */
  readonly adminApiPublic?: boolean;
  /**
   * Sources admitted on 8443, the admin API's mutual-TLS listener. Default: ingressCidrs with
   * connectivity=internal (private ranges; the console's security group is admitted too). With connectivity=public the
   * default is adminApiAllowCidrs when set (the Admin Center's fixed egress IP), otherwise nobody: the admin API isn't
   * internet-facing unless 0.0.0.0/0 is given here on purpose, which leaves mutual TLS and the admin keys as its only lock.
   */
  readonly adminIngressCidrs?: string[];
  /** true: the database runs Multi-AZ (a standby in a second AZ; about twice the instance cost). Default false. */
  readonly dbMultiAz?: boolean;
  /** true: CloudWatch Container Insights on the ECS cluster (billed as custom metrics). Default false. */
  readonly containerInsights?: boolean;
  /**
   * true: a VPC Block Public Access exclusion (allow-bidirectional) for the gateway's VPC, made
   * before the service starts. Needed with connectivity=public in an account and Region where BPA is on: without it the
   * tasks can't reach the identity provider and the load balancer receives no clients. Default false; deploy.sh refuses
   * a public deploy under BPA without it or an existing exclusion.
   */
  readonly bpaExclusion?: boolean;
}

const DB_NAME = 'claude_gateway';

/**
 * The same Fargate deployment setup.sh provisions, expressed in CDK L2 constructs.
 * A WORKED EXAMPLE — see the repo README "Productionising" before relying on it.
 */
export class GatewayStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: GatewayStackProps) {
    super(scope, id, props);

    // Name prefix for the stack's named resources. Mirrors setup.sh's PROJECT so
    // the two tracks name resources identically; deploy.sh passes it from GATEWAY_NAME.
    const gatewayName = props.gatewayName ?? 'claude-gateway';
    // Region of the Bedrock endpoint; defaults to the deploy region. The gateway uses
    // us.anthropic.* (US geo) inference profiles, so this is a US Region.
    const bedrockRegion = props.bedrockRegion ?? this.region;

    // ── ECR repository (the pass-1 target) ────────────────────────────────────
    // Created first so the image can be built+pushed before the service exists.
    const repo = new ecr.Repository(this, 'Repo', {
      repositoryName: gatewayName,
      imageScanOnPush: true,
      // Example posture: clean teardown. Harden for production (see README).
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });

    new cdk.CfnOutput(this, 'EcrRepositoryUri', { value: repo.repositoryUri });

    // Pass 1 stops here: create just the repo, then build+push the image.
    if (!props.imageReady) {
      new cdk.CfnOutput(this, 'NextStep', {
        value:
          'Pass 1 complete. Build + push the image to the repo above, then re-run: ' +
          'cdk deploy -c imageReady=true -c connectivity=public|internal -c vpcId=vpc-...|createVpc=true -c publicUrl=... -c zoneName=... -c ingressCidr=... ' +
          '-c certArn=... (imported ACM cert for the gateway hostname).',
      });
      return;
    }

    // Pass-2 required inputs. We fail fast with a clear message rather than let
    // CDK synth a half-configured stack.
    const publicUrl = req(props.publicUrl, 'publicUrl');
    const zoneName = req(props.zoneName, 'zoneName');
    const certArn = req(props.certArn, 'certArn');
    // Connectivity, ingress CIDRs and the WAF (see Connectivity).
    const connectivity = props.connectivity;
    if (connectivity !== 'public' && connectivity !== 'internal') {
      throw new Error(
        `Missing or invalid context "connectivity" (${JSON.stringify(connectivity ?? null)}). Choose how the gateway is reached: ` +
          `-c connectivity=public (internet-facing load balancer; Claude Desktop without a VPN) or -c connectivity=internal ` +
          `(private load balancer; needs a VPN or another private network path). See README "How the gateway is reached".`,
      );
    }
    const internal = connectivity === 'internal';
    const ingressCidrs = props.ingressCidrs?.length ? props.ingressCidrs : [req(props.ingressCidr, 'ingressCidr')];
    for (const c of ingressCidrs) {
      if (!parseCidr(c)) throw new Error(`ingressCidr: '${c}' isn't an IPv4 CIDR like 10.100.0.0/16`);
      if (internal && c === '0.0.0.0/0') {
        throw new Error('ingressCidr 0.0.0.0/0 with connectivity=internal: list the VPN or office ranges people connect from');
      }
    }
    const wafOn = props.waf ?? !internal;
    // Which VPC, with no default: an existing one (vpcId) or a new one (createVpc). Moving a
    // stack between the two would delete or orphan its VPC, so the choice is always explicit.
    if (!props.vpcId === !props.createVpc) {
      throw new Error(props.vpcId
        ? 'Set vpcId (an existing VPC) or createVpc=true (a new VPC), not both'
        : 'Choose the VPC: -c vpcId=vpc-... for an existing VPC (the usual case), or -c createVpc=true to create one. ' +
          'See README "How the gateway is reached".');
    }
    // publicUrl is https://<host>; the record name is the host part.
    const recordHost = publicUrl.replace(/^https?:\/\//, '');

    // With zoneId the zone is used as given, public or private, so no private-zone lookup
    // runs. The record is an alias to the load balancer. For connectivity=internal a public zone works too: an internal
    // load balancer's name resolves to its private IPs, which is what the CLI's /login checks.
    const privateZone = props.zoneId
      ? route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
          hostedZoneId: props.zoneId,
          zoneName,
        })
      : route53.HostedZone.fromLookup(this, 'Zone', { domainName: zoneName, privateZone: true });

    // The one certificate both listeners share: an imported ACM cert for the
    // gateway hostname. The CLI pins its SHA-256 fingerprint on first /login
    // (the CertFingerprintHint output below prints how to read it). Want no
    // prompt? Import a public, browser-trusted ACM cert — DNS validation needs
    // no public endpoint, so the ALB can stay internal (see docs/deployment.md).
    const certificate = acm.Certificate.fromCertificateArn(this, 'Cert', certArn);

    // ── VPC (2 AZs, public + private) ─────────────────────────────────────────
    // All AWS-service traffic uses the VPC endpoints below and never touches the internet. The identity provider (a
    // public OIDC issuer) and the public images need a way out: connectivity=internal gives the private subnets one NAT
    // gateway; connectivity=public runs the tasks in the public subnets with public IPs instead.
    // An existing VPC's private subnets are PRIVATE_WITH_EGRESS to CDK whatever their egress (NAT, a Transit Gateway or
    // none): its lookup marks subnets isolated only when they are tagged so.
    const privateType = internal || props.vpcId ? ec2.SubnetType.PRIVATE_WITH_EGRESS : ec2.SubnetType.PRIVATE_ISOLATED;
    const vpc = props.vpcId
      ? (ec2.Vpc.fromLookup(this, 'Vpc', { vpcId: props.vpcId }) as ec2.IVpc)
      : new ec2.Vpc(this, 'Vpc', {
          // Dedicated range that overlaps no existing VPC in the account.
          ipAddresses: ec2.IpAddresses.cidr(VPC_CIDR),
          maxAzs: 2,
          // connectivity=public: no NAT gateway. Tasks run in public subnets with an
          // auto-assigned public IP for the IdP (Cognito) leg and the public images; their SG only admits the ALB.
          // RDS stays in isolated subnets. connectivity=internal: one NAT gateway, and the private subnets route to it.
          natGateways: internal ? 1 : 0,
          ipProtocol: ec2.IpProtocol.IPV4_ONLY,
          subnetConfiguration: [
            { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
            { name: 'private', subnetType: privateType, cidrMask: 24 },
          ],
        });
    // A VPC this stack creates gets a flow log (accepted and rejected traffic) in CloudWatch
    // Logs, kept as long as the gateway's own log. An existing VPC (vpcId) is the owner's to log; it isn't changed.
    if (!props.vpcId) {
      const flowLogGroup = new logs.LogGroup(this, 'VpcFlowLogs', {
        logGroupName: `/${gatewayName}/vpc-flow-logs`,
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      (vpc as ec2.Vpc).addFlowLog('FlowLog', {
        destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogGroup),
        trafficType: ec2.FlowLogTrafficType.ALL,
      });
    }

    // ── Interface VPC endpoints (AWS backbone, no internet) + S3 gateway ──────
    // Always created for a fresh VPC. When reusing a VPC (`vpcId`), set
    // `createVpcEndpoints=false` IF that VPC already has these endpoints —
    // AWS allows only one private-DNS-enabled interface endpoint per service per
    // VPC, so recreating them fails the deploy. Skipping them is safe ONLY when
    // the reused VPC provides the same private egress; otherwise AWS traffic
    // silently falls back to the internet via NAT (see props doc).
    const createVpcEndpoints = props.createVpcEndpoints ?? true;
    const vpceSg = new ec2.SecurityGroup(this, 'VpceSg', {
      vpc,
      description: 'VPC endpoints: 443 from the gateway task SG',
      allowAllOutbound: true,
    });
    if (createVpcEndpoints) {
      const addIfaceEndpoint = (id: string, svc: ec2.InterfaceVpcEndpointAwsService) =>
        vpc.addInterfaceEndpoint(id, { service: svc, securityGroups: [vpceSg], privateDnsEnabled: true });
      addIfaceEndpoint('BedrockRuntimeEndpoint', ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME);
      addIfaceEndpoint('SecretsManagerEndpoint', ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER);
      addIfaceEndpoint('EcrApiEndpoint', ec2.InterfaceVpcEndpointAwsService.ECR);
      addIfaceEndpoint('EcrDockerEndpoint', ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER);
      addIfaceEndpoint('CloudWatchLogsEndpoint', ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS);
      addIfaceEndpoint('CloudWatchMonitoringEndpoint', ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_MONITORING);
      vpc.addGatewayEndpoint('S3Endpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 });
    }

    // ── Three-tier security groups ────────────────────────────────────────────
    // The ALB's own security group is created by the ApplicationLoadBalanced-
    // FargateService pattern below; we set openListener:false there and restrict
    // its 443 ingress to ingressCidr after construction (a standalone ALB SG here
    // would be dangling, since the pattern attaches its own).
    const taskSg = new ec2.SecurityGroup(this, 'TaskSg', {
      vpc,
      description: 'Gateway tasks: 8080 from the ALB only',
      allowAllOutbound: true,
    });
    // ALB -> task on 8080 is wired by the pattern; here we only add task -> endpoints.
    vpceSg.connections.allowFrom(taskSg, ec2.Port.tcp(443), 'tasks to VPC endpoints');
    // connectivity=internal: the console's API Lambda runs in the private subnets with this
    // group (stack output ConsoleSecurityGroupId), and the load balancer admits it on 8443 (admin API). The VPC
    // endpoints need no rule for it: CDK opens each interface endpoint to the whole VPC range on 443. The group lives
    // here so every rule on a gateway resource stays in this stack, which is why the console is deleted first.
    const consoleSg = internal
      ? new ec2.SecurityGroup(this, 'ConsoleSg', {
          vpc,
          description: 'Gateway console API: the admin API on 8443',
          allowAllOutbound: true,
        })
      : null;

    // ── RDS PostgreSQL 16 (private, not public, encrypted, managed master secret)─
    // Example posture: easy teardown. See README "Productionising" to harden
    // (deletion protection, multi-AZ, longer backups, RETAIN) the moment you
    // enable spend limits, because then Postgres holds durable spend + PII.
    const db = new rds.DatabaseInstance(this, 'Db', {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      vpc,
      vpcSubnets: { subnetType: privateType },
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.BURSTABLE4_GRAVITON, ec2.InstanceSize.MICRO),
      databaseName: DB_NAME,
      // RDS-managed master secret (JSON username/password). Gateway connects as
      // the master user, which has CREATE TABLE for the boot migrations.
      credentials: rds.Credentials.fromGeneratedSecret('gateway'),
      allocatedStorage: 20,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      multiAz: props.dbMultiAz ?? false, // opt-in (-c dbMultiAz=true): a second instance's cost
      publiclyAccessible: false,
      // Admin API (spend limits) is enabled, so Postgres holds durable spend,
      // audit and PII: keep backups and protect against deletion. Still single-AZ (cost).
      backupRetention: cdk.Duration.days(7),
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
    });
    const dbSecret = db.secret!;
    // RDS SG: 5432 from the task SG ONLY (never a CIDR).
    db.connections.allowFrom(taskSg, ec2.Port.tcp(5432), 'gateway tasks to RDS');

    // ── Gateway-owned secrets (DB creds come from the RDS-managed secret) ─────
    const jwtSecret = new secretsmanager.Secret(this, 'JwtSecret', {
      secretName: `${gatewayName}-jwt-secret`,
      description: 'Claude gateway JWT signing secret (>=32 bytes)',
      generateSecretString: {
        // >= 32 bytes of entropy; no JSON wrapper — the whole string is the secret.
        passwordLength: 44,
        excludePunctuation: false,
      },
    });
    const oidcSecret = new secretsmanager.Secret(this, 'OidcClientSecret', {
      secretName: `${gatewayName}-oidc-client-secret`,
      description: 'Claude gateway OIDC client secret — seeded out-of-band after deploy',
      // Generated placeholder rather than a fixed value ON PURPOSE: `generateSecretString`
      // only sets the value at CREATE time and CloudFormation never overwrites it on
      // update, so seeding the real secret out-of-band survives future deploys. A fixed
      // `secretStringValue` would reset the real value to the placeholder on every deploy.
      // deploy.sh seeds it from .env OIDC_CLIENT_SECRET (see its Step 4b); with setup.sh
      // export OIDC_CLIENT_SECRET so it seeds the value directly. Either way:
      //   aws secretsmanager put-secret-value --secret-id <gatewayName>-oidc-client-secret \
      //     --secret-string '<your-oidc-client-secret>'
      generateSecretString: {
        // Placeholder entropy only — the real IdP client secret is seeded post-deploy.
        passwordLength: 32,
        excludePunctuation: true,
      },
    });
    // Admin API keys (created out-of-band with `openssl rand -base64 32`).
    // ecs.Secret.fromSecretsManager grants the EXECUTION role GetSecretValue on each.
    const adminWriteSecret = secretsmanager.Secret.fromSecretNameV2(this, 'AdminWriteKey', `${gatewayName}-admin-write-key`);
    const adminReadSecret = secretsmanager.Secret.fromSecretNameV2(this, 'AdminReadKey', `${gatewayName}-admin-read-key`);
    // The certificate the gateway serves to the ALB (listen.tls in gateway.yaml), as JSON
    // {cert, key}: a long-lived self-signed cert created out-of-band (see cdk/README.md "TLS inside the VPC"). The ALB
    // doesn't validate backend certificates, so this encrypts the ALB → task hop; it doesn't authenticate it. Written
    // into the task by the tls-init container below, never baked into the image.
    const backendTlsSecret = secretsmanager.Secret.fromSecretNameV2(this, 'BackendTls', `${gatewayName}-backend-tls`);
    // ── Log group (gateway stderr: audit events + operational logs) ───────────
    const logGroup = new logs.LogGroup(this, 'GatewayLogGroup', {
      logGroupName: `/${gatewayName}/gateway`,
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ── ECS cluster ───────────────────────────────────────────────────────────
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: gatewayName,
      // Opt-in (-c containerInsights=true): billed as custom metrics.
      ...(props.containerInsights ? { containerInsightsV2: ecs.ContainerInsights.ENABLED } : {}),
    });


    // ── Gateway task role: dual-ARN Bedrock policy ────────────────────────────
    // BOTH inference-profile (us.anthropic.*) AND foundation-model (anthropic.*)
    // ARNs — missing either yields 403 on invoke. auth: {} in gateway.yaml picks
    // this up via the ECS container-credentials endpoint (no IMDS, no hop-limit trap).
    const taskRole = new iam.Role(this, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'Claude gateway task role: Bedrock invoke + CloudWatch metrics',
    });
    taskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'bedrock:InvokeModel',
          'bedrock:InvokeModelWithResponseStream',
          // From 2.1.260 the gateway counts an ABORTED request's input tokens with
          // Bedrock's free CountTokens API. It is not load-bearing: on failure the
          // gateway logs one warning and falls back to a max_tokens:1 invoke, so the
          // grant buys a free path instead of a billable probe. Verified 2026-09-15:
          // Bedrock's CountTokens takes only a BARE foundation-model id (the gateway
          // strips the us. prefix itself), and of this catalog only
          // anthropic.claude-haiku-4-5-20251001-v1:0 supports it — Opus 5 and Sonnet 5
          // return "The provided model doesn't support counting tokens", so they take
          // the fallback whatever IAM says.
          'bedrock:CountTokens',
        ],
        resources: [
          // US geo cross-region inference profiles (gateway.yaml uses us.anthropic.*).
          // The profile ARN is scoped to the source (bedrock) region, a US Region. A US
          // profile routes among us-east-1, us-east-2 and us-west-2, so the foundation-model
          // grant names those three Regions. (it was every Region)
          `arn:aws:bedrock:${bedrockRegion}:${this.account}:inference-profile/us.anthropic.*`,
          ...US_PROFILE_REGIONS.map((r) => `arn:aws:bedrock:${r}::foundation-model/anthropic.*`),
        ],
      }),
    );
    taskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
        // The ADOT sidecar sends OTLP to CloudWatch's OTLP endpoint, which carries no
        // namespace, so IfExists lets it through; a PutMetricData API call is limited to the gateway's own namespace.
        // https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/iam-cw-condition-keys-namespace.html
        conditions: { StringEqualsIfExists: { 'cloudwatch:namespace': gatewayName } },
      }),
    );

    // ── Gateway Fargate service behind an internal IPv4 ALB ───────────────────
    // IPv4-only on purpose: internal dual-stack ALBs return public-range AAAA
    // records that /login rejects.
    // The image tag is a stack parameter, so rolling a new image is a parameter change
    // on the deployed template (UpdateStack with UsePreviousTemplate), with nothing to synthesize: the console's
    // Deploy does exactly that, and so can `aws cloudformation update-stack`. CloudFormation then replaces the task
    // definition and updates the service (rolling, circuit breaker with rollback) and rolls back the stack if the
    // service doesn't settle. -c imageTag is only the parameter's DEFAULT, used when the stack is created; on an
    // existing stack `cdk deploy` keeps the deployed value (its --previous-parameters default), so infrastructure
    // deploys never move the image. To move it from a laptop: cdk deploy --parameters ImageTag=<tag>.
    const imageTag = new cdk.CfnParameter(this, 'ImageTag', {
      type: 'String',
      default: props.imageTag,
      allowedPattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$',
      constraintDescription: 'an ECR image tag (letters, digits, ".", "_" and "-")',
      description: `Tag of the gateway image in the ${gatewayName} ECR repository that the service runs`,
    });
    const image = ecs.ContainerImage.fromEcrRepository(repo, imageTag.valueAsString);
    const fargate = new ecsPatterns.ApplicationLoadBalancedFargateService(this, 'Gateway', {
      cluster,
      serviceName: gatewayName,
      cpu: 512,
      memoryLimitMiB: 1024,
      desiredCount: 2, // zero-downtime rolling deploys + AZ resilience; Postgres is the shared layer
      minHealthyPercent: 100, // keep all replicas up during a rolling deploy (the gateway is stateless)
      circuitBreaker: { rollback: true }, // fail a bad deploy fast and roll back instead of hanging for hours
      // connectivity=public: internet-facing ALB for Claude Desktop without a VPN, tasks with
      // public IPs (egress without NAT; their SG blocks inbound). connectivity=internal: internal ALB and tasks in the
      // private subnets. Either way 443 ingress comes only from ingressCidrs below.
      publicLoadBalancer: !internal,
      ipAddressType: elbv2.IpAddressType.IPV4,
      openListener: false, // don't open 443 to 0.0.0.0/0; we restrict to ingressCidrs below
      taskSubnets: { subnetType: internal ? ec2.SubnetType.PRIVATE_WITH_EGRESS : ec2.SubnetType.PUBLIC },
      assignPublicIp: !internal,
      securityGroups: [taskSg],
      protocol: elbv2.ApplicationProtocol.HTTPS,
      certificate,
      sslPolicy: elbv2.SslPolicy.TLS13_RES,
      // TLS on the inside hop too: the gateway serves HTTPS on 8443 (listen.tls).
      targetProtocol: elbv2.ApplicationProtocol.HTTPS,
      idleTimeout: cdk.Duration.seconds(3600), // long streaming responses
      // Route 53 private record: claude-gateway.<zoneName> → the internal ALB.
      domainName: recordHost,
      domainZone: privateZone,
      healthCheckGracePeriod: cdk.Duration.seconds(120),
      taskImageOptions: {
        image,
        containerPort: 8443,
        taskRole,
        // NO non-secret app config here — it's baked into the image by design.
        // DB_HOST is the non-secret RDS endpoint (the RDS-managed secret holds
        // only username/password, not host).
        environment: {
          CLAUDE_GATEWAY_LOG_LEVEL: 'info',
          CLAUDE_CONFIG_DIR: '/tmp/.claude',
          DB_HOST: db.dbInstanceEndpointAddress,
          CLAUDE_GATEWAY_ALLOW_LOOPBACK: '1', // ADOT sidecar is on localhost
        },
        secrets: {
          GATEWAY_JWT_SECRET: ecs.Secret.fromSecretsManager(jwtSecret),
          OIDC_CLIENT_SECRET: ecs.Secret.fromSecretsManager(oidcSecret),
          DB_USER: ecs.Secret.fromSecretsManager(dbSecret, 'username'),
          DB_PASSWORD: ecs.Secret.fromSecretsManager(dbSecret, 'password'),
          GATEWAY_ADMIN_WRITE_KEY: ecs.Secret.fromSecretsManager(adminWriteSecret),
          GATEWAY_ADMIN_READ_KEY: ecs.Secret.fromSecretsManager(adminReadSecret),
        },
        logDriver: ecs.LogDrivers.awsLogs({ streamPrefix: 'gateway', logGroup }),
      },
    });

    // Give the gateway's SIGTERM drain room to finish. From 2.1.274 the gateway lets
    // in-flight requests complete for up to 25s before exiting
    // (CLAUDE_GATEWAY_DRAIN_TIMEOUT_MS) instead of cutting every open stream; ECS
    // SIGKILLs the container at stopTimeout, so a value below that window truncates
    // the drain and a rolling deploy severs live streaming responses again — the very
    // thing the 3600s ALB idle timeout above exists to prevent. The ECS default is 30s,
    // which only just covers 25s, so pin it explicitly with headroom.
    // VPC Block Public Access exclusion for this VPC (props.bpaExclusion), in place before the
    // tasks start and the load balancer receives traffic.
    if (props.bpaExclusion) {
      if (internal) throw new Error('bpaExclusion is for connectivity=public: an internal gateway takes no client traffic through the internet gateway');
      const bpa = new ec2.CfnVPCBlockPublicAccessExclusion(this, 'BpaExclusion', { internetGatewayExclusionMode: 'allow-bidirectional', vpcId: vpc.vpcId });
      fargate.service.node.addDependency(bpa);
      fargate.loadBalancer.node.addDependency(bpa);
    }
    // ApplicationLoadBalancedFargateService's taskImageOptions exposes no stopTimeout,
    // hence the property override. Index 0 is the taskImageOptions container ("web");
    // the ADOT sidecar added below is index 1. The CDK test asserts the container
    // named "web" is the one carrying it, so a reordering can't silently move it.
    const cfnGatewayTaskDef = fargate.taskDefinition.node.defaultChild as ecs.CfnTaskDefinition;
    cfnGatewayTaskDef.addPropertyOverride('ContainerDefinitions.0.StopTimeout', 40);

    // ALB → gateway over TLS. The gateway reads listen.tls.cert/key as FILES, the image is
    // distroless (no shell to write them at boot) and Fargate can't mount a secret as a file, so a one-shot init
    // container copies the PEMs from Secrets Manager into an in-task volume that the gateway mounts read-only. The
    // gateway container waits for it to exit successfully. Pinned by digest: it runs as root inside the task.
    // Alpine instead of busybox: the same shell tools, plus a package database a
    // vulnerability scanner can read (Trivy can't scan the busybox image). Trivy on 2026-11-16: 0 critical, 0 high.
    fargate.taskDefinition.addVolume({ name: 'tls' });
    const tlsInit = fargate.taskDefinition.addContainer('tls-init', {
      containerName: 'tls-init',
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf'),
      essential: false,
      // 65532 = distroless :nonroot, the uid the gateway runs as. Key 0600, cert 0644.
      command: ['sh', '-c', 'umask 077 && printf "%s\\n" "$TLS_CERT" > /tls/cert.pem && printf "%s\\n" "$TLS_KEY" > /tls/key.pem && chmod 0644 /tls/cert.pem && chown 65532:65532 /tls/cert.pem /tls/key.pem'],
      secrets: {
        TLS_CERT: ecs.Secret.fromSecretsManager(backendTlsSecret, 'cert'),
        TLS_KEY: ecs.Secret.fromSecretsManager(backendTlsSecret, 'key'),
      },
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'tls-init', logGroup }),
      memoryReservationMiB: 32,
    });
    tlsInit.addMountPoints({ containerPath: '/tls', sourceVolume: 'tls', readOnly: false });
    const gatewayContainer = fargate.taskDefinition.defaultContainer!;
    gatewayContainer.addMountPoints({ containerPath: '/etc/claude/tls', sourceVolume: 'tls', readOnly: true });
    gatewayContainer.addContainerDependencies({ container: tlsInit, condition: ecs.ContainerDependencyCondition.SUCCESS });

    // The ALB's 443 ingress comes from ingressCidrs. openListener:false above suppressed the
    // pattern's default wide-open rule, so these are the only ingress rules.
    // With connectivity=public an ingress CIDR may be 0.0.0.0/0 (Claude Desktop users
    // anywhere). Every gateway route except /, /healthz, /readyz, OAuth discovery and the
    // sign-in pages answers 401 without a session (probed 2026-10-05); the WAF and ALB
    // hardening below sit in front of it. Claude Code still needs a private gateway address.
    for (const cidr of ingressCidrs) {
      fargate.loadBalancer.connections.allowFrom(
        ec2.Peer.ipv4(cidr),
        ec2.Port.tcp(443),
        cidr === '0.0.0.0/0' ? 'internet to ALB (HTTPS)' : 'developers to ALB (HTTPS)',
      );
    }

    // ALB hardening: HSTS on every response (the gateway sets none), and drop headers with
    // invalid names before they reach the gateway (request-smuggling class of issues).
    // HSTS is a LISTENER attribute (response header modification); setting it on the load balancer fails the
    // deploy with "attribute key … is not recognized" (seen 2026-10-05, rolled back cleanly).
    const hsts: elbv2.CfnListener.ListenerAttributeProperty[] = [
      { key: 'routing.http.response.strict_transport_security.header_value', value: 'max-age=31536000; includeSubDomains' },
    ];
    (fargate.listener.node.defaultChild as elbv2.CfnListener).listenerAttributes = hsts;
    fargate.loadBalancer.setAttribute('routing.http.drop_invalid_header_fields.enabled', 'true');
    // Load balancer access logs (every request, both listeners) in a private bucket. Elastic
    // Load Balancing writes them with SSE-S3, the only encryption it supports for access logs. Kept 90 days, like the
    // gateway's log; the bucket is retained when the stack is deleted (see docs/teardown.md).
    const accessLogs = new s3.Bucket(this, 'AlbAccessLogs', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ expiration: cdk.Duration.days(90) }],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    fargate.loadBalancer.logAccessLogs(accessLogs, 'alb');
    new cdk.CfnOutput(this, 'AlbAccessLogBucket', { value: accessLogs.bucketName, description: 'Load balancer access logs (kept 90 days; retained on stack deletion)' });

    // The admin API (/v1/organizations/*: spend limits, their audit) is served only over
    // MUTUAL TLS, on a second listener (8443). The ALB verifies the caller's client certificate against a trust store
    // holding our own CA (cdk/mtls/admin-ca.pem; its key lives in Secrets Manager <gatewayName>-admin-mtls-ca and is
    // used only to issue client certificates). The console presents <gatewayName>-admin-mtls-client. So reaching the
    // admin API takes a certificate from that CA AND an admin key: a leaked key alone no longer suffices, and the
    // listener answers nothing else (fixed 404), so no gateway route is exposed twice. The same ACM certificate serves
    // both listeners, so callers verify the server as usual.
    // The CA bundle is a CDK asset: the bootstrap assets bucket is versioned and already holds it after `cdk deploy`,
    // so no extra bucket or deployment Lambda. Replacing the PEM re-uploads it and modifies the trust store in place.
    // On 443 the same paths answer 403 (fixed response, before the forward), unless adminApiPublic keeps them open
    // for the one deploy during which the console moves over. Defence in depth: the WAF's UnknownPath rule already
    // refuses un-normalised spellings (/v1/./organizations, %-encoding) on every listener, and the keys still apply.
    const adminCaFile = props.adminCaFile ?? joinPath(__dirname, '../mtls/admin-ca.pem');
    if (!existsSync(adminCaFile)) {
      throw new Error(`Admin API mutual TLS needs the CA certificate at ${adminCaFile} (see README "Admin API over mutual TLS"; or -c adminCaFile=...)`);
    }
    const adminCa = new s3assets.Asset(this, 'AdminCaBundle', { path: adminCaFile });
    const trustStore = new elbv2.TrustStore(this, 'AdminTrustStore', {
      trustStoreName: `${gatewayName}-admin-mtls`.slice(0, 32).replace(/-$/, ''),
      bucket: adminCa.bucket,
      key: adminCa.s3ObjectKey,
    });
    const adminPaths = ['/v1/organizations', '/v1/organizations/*'];
    const jsonError = (status: number, type: string, message: string) => elbv2.ListenerAction.fixedResponse(status, {
      contentType: 'application/json', messageBody: JSON.stringify({ error: { type, message } }),
    });
    const adminListener = fargate.loadBalancer.addListener('AdminListener', {
      port: 8443,
      protocol: elbv2.ApplicationProtocol.HTTPS,
      certificates: [certificate],
      sslPolicy: elbv2.SslPolicy.TLS13_RES,
      open: false, // ingress added below, from adminIngressCidrs (and the console's group with connectivity=internal)
      mutualAuthentication: {
        mutualAuthenticationMode: elbv2.MutualAuthenticationMode.VERIFY,
        trustStore,
        ignoreClientCertificateExpiry: false,
      },
      defaultAction: jsonError(404, 'not_found_error', 'Not found'),
    });
    adminListener.addAction('AdminApi', {
      priority: 1,
      conditions: [elbv2.ListenerCondition.pathPatterns(adminPaths)],
      action: elbv2.ListenerAction.forward([fargate.targetGroup]),
    });
    (adminListener.node.defaultChild as elbv2.CfnListener).listenerAttributes = hsts;
    // 8443 has its own source list (adminIngressCidrs; see the prop for the defaults), so a
    // public gateway's admin API isn't internet-facing just because 443 is.
    const adminAllowCidrs = String(this.node.tryGetContext('adminApiAllowCidrs') ?? '').split(',').map((c) => c.trim()).filter(Boolean);
    const adminIngress = props.adminIngressCidrs ?? (internal ? ingressCidrs : adminAllowCidrs);
    for (const c of adminIngress) {
      if (!parseCidr(c)) throw new Error(`adminIngressCidrs: '${c}' isn't an IPv4 CIDR like 203.0.113.7/32`);
      if (internal && c === '0.0.0.0/0') throw new Error('adminIngressCidrs 0.0.0.0/0 with connectivity=internal: list the private ranges admins connect from');
    }
    for (const cidr of adminIngress) {
      fargate.loadBalancer.connections.allowFrom(
        ec2.Peer.ipv4(cidr),
        ec2.Port.tcp(8443),
        cidr === '0.0.0.0/0' ? 'internet to ALB (admin API, mutual TLS; chosen with adminIngressCidrs)'
          : internal ? 'admins to ALB (admin API, mutual TLS)' : 'console to ALB (admin API, mutual TLS)',
      );
    }
    if (!internal && !adminIngress.length) {
      cdk.Annotations.of(this).addWarning('connectivity=public with no adminIngressCidrs: the admin API on 8443 admits no one, so the ' +
        'Admin Center can\'t reach it. Give it the Admin Center\'s fixed egress IP (ADMIN_INGRESS_CIDRS=<AdminEgressIp>/32), or ' +
        '0.0.0.0/0 to rely on mutual TLS and the admin keys alone.');
    }
    if (consoleSg) fargate.loadBalancer.connections.allowFrom(consoleSg, ec2.Port.tcp(8443), 'console to ALB (admin API, mutual TLS)');
    if (!props.adminApiPublic) {
      fargate.listener.addAction('AdminApiMutualTlsOnly', {
        priority: 1,
        conditions: [elbv2.ListenerCondition.pathPatterns(adminPaths)],
        action: jsonError(403, 'permission_error', 'The admin API is served on port 8443 with a client certificate'),
      });
    }
    new cdk.CfnOutput(this, 'AdminApiUrl', {
      value: `${publicUrl}:8443`,
      description: 'Admin API origin (mutual TLS; client certificate from the admin CA + admin key)',
    });

    // WAF in front of the ALB.
    //  - AWS IP reputation list: known bots, scanners and malicious sources.
    //  - Known bad inputs: Log4j/JNDI, Java deserialisation and similar exploit payloads.
    //  - Requests without a bearer token (sign-in flow, landing page, probes) are rate limited
    //    per IP. Authenticated traffic (inference, telemetry, bootstrap) is never rate limited
    //    here: the gateway verifies the token and shared office NATs carry many developers.
    // Body-inspecting rule sets such as the Core rule set are left out on purpose: prompts
    // routinely contain code that trips XSS/SQLi signatures and would block real work.
    //  Three more rules after internet scanners showed up (25 outside IPs in
    //  48 h, all refused by the gateway). They started in COUNT mode and block by default since
    //  2026-10-07; -c wafEnforce=false returns them to count.
    //  - Unknown paths: anything that isn't a gateway route. Scanners walk hundreds of paths
    //    (/etc/passwd, /graphql, /admin…); only these exist: / /device /healthz /readyz,
    //    /.well-known/* and /oauth/* (sign-in), /v1/* /user/* /managed/* (token required).
    //  - A stricter unauthenticated rate limit (100 per IP per 5 min; the 300 rule keeps blocking).
    //  - AWS anonymous IP list: VPNs, Tor, proxies and hosting providers (most scanners run on rented
    //    cloud servers). Can catch a person on a commercial VPN, hence count first.
    //  WAF logs (A) go to CloudWatch with the authorization and cookie headers redacted.
    //  Tightened after 30 days of logs (no own traffic matched any count-mode rule):
    //  - Known routes are now the exact paths the gateway serves (read from the claude 2.1.274 binary and checked
    //    against every path our own clients sent), not prefixes. `/` (the landing page, which names the identity
    //    provider and the gateway version) is no longer one of them: no client needs it.
    //  - Admin API lock (-c adminApiAllowCidrs=a.b.c.d/32,…): /v1/organizations/* only from those addresses (the
    //    console's fixed egress IP). Path normalised first so /v1/./organizations or %-encoding can't slip past.
    //    The same addresses don't count toward the unauthenticated rate limits (the console calls with x-api-key).
    //    Since 2026-10-14 the admin API is behind mutual TLS on 8443 (above), which needs no fixed IP; this stays as
    //    an optional extra lock for deployments that have one.
    //  - Anonymous IP list: the hosting-provider sub-list stays in count. It is every cloud range, so it would block
    //    people working from cloud desktops and CI; VPNs, Tor and proxies block.
    //  All of it only with the WAF on (props.waf; default on for connectivity=public).
    const adminCidrs = String(this.node.tryGetContext('adminApiAllowCidrs') ?? '').split(',').map((c) => c.trim()).filter(Boolean);
    for (const c of adminCidrs) if (!/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(c)) throw new Error(`adminApiAllowCidrs: '${c}' isn't an IPv4 CIDR like 203.0.113.7/32`);
    if (adminCidrs.length && !wafOn) throw new Error('adminApiAllowCidrs is a WAF rule: deploy with -c waf=true, or leave it unset');
    if (wafOn) {
      const unauthLimit = Number(this.node.tryGetContext('wafUnauthRateLimit') ?? 300); // per IP per 5 min
      const strictLimit = Number(this.node.tryGetContext('wafStrictRateLimit') ?? 100); // per IP per 5 min
      // Block by default since 2026-10-07 (30 days of logs, no own traffic matched); -c wafEnforce=false puts the
      // three rules back in count, e.g. while trying a new client.
      const enforce = this.node.tryGetContext('wafEnforce') !== 'false';
      const vis = (name: string) => ({ cloudWatchMetricsEnabled: true, sampledRequestsEnabled: true, metricName: `${gatewayName}-${name}` });
      const path = (searchString: string, positionalConstraint: 'EXACTLY' | 'STARTS_WITH') => ({ byteMatchStatement: {
        fieldToMatch: { uriPath: {} }, positionalConstraint, searchString, textTransformations: [{ priority: 0, type: 'NONE' }] } });
      // Every route the gateway serves plus /api/hello, Claude Code's connectivity check.
      // 2.1.290+ adds POST /device/deny (the Deny button on the sign-in approval page) and serves GET /api/oauth/usage
      // (Claude Code's spend-limit bar in /usage and the status line): both read from the 2.1.309 binary's request
      // handler and checked against a local 2.1.309. An older gateway answers them 401/404, so allowing them first is safe.
      // 2.1.317+ serves the admin cost report, GET /v1/organizations/analytics/cost: the only
      // route the 2.1.319 binary's strings add that a local 2.1.319 answers (200 with the write key; 2.1.309 401).
      const knownRoutes = [
        ...['/device', '/device/deny', '/healthz', '/readyz', '/api/hello', '/api/oauth/usage', '/.well-known/oauth-authorization-server',
          '/oauth/device_authorization', '/oauth/token', '/oauth/callback', '/user/bootstrap', '/managed/settings',
          '/v1/messages', '/v1/messages/count_tokens', '/v1/models', '/v1/logs', '/v1/metrics', '/v1/traces',
          '/v1/organizations/spend_limits', '/v1/organizations/analytics/cost'].map((p) => path(p, 'EXACTLY')),
        path('/v1/organizations/spend_limits/', 'STARTS_WITH'), // /effective, /audit, /<id>
      ];
      const noBearer = { notStatement: { statement: { byteMatchStatement: {
        fieldToMatch: { singleHeader: { Name: 'authorization' } }, positionalConstraint: 'STARTS_WITH', searchString: 'Bearer ',
        textTransformations: [{ priority: 0, type: 'NONE' }] } } } };
      const adminSet = adminCidrs.length ? new wafv2.CfnIPSet(this, 'AdminApiAllowlist', {
        name: `${gatewayName}-admin-api-allow`, scope: 'REGIONAL', ipAddressVersion: 'IPV4', addresses: adminCidrs,
        description: 'Sources allowed to call the admin API /v1/organizations - the console egress IP',
      }) : null;
      const notAdmin = adminSet ? { notStatement: { statement: { ipSetReferenceStatement: { arn: adminSet.attrArn } } } } : null;
      const adminPath = { byteMatchStatement: { fieldToMatch: { uriPath: {} }, positionalConstraint: 'STARTS_WITH', searchString: '/v1/organizations',
        textTransformations: [{ priority: 0, type: 'URL_DECODE' }, { priority: 1, type: 'NORMALIZE_PATH' }, { priority: 2, type: 'LOWERCASE' }] } };
      // Rate limits count requests without a bearer token, except from the admin allowlist and (once 443 refuses them)
      // admin paths. The console calls the admin API with x-api-key, not a bearer token, from
      // its Lambda's IP, and makes one call per person on a bulk cap edit (up to 200): counted, they hit the 100 / 5 min
      // limit and the console's own reads then got 403 for minutes (seen from a laptop at 134 calls). Leaving them out
      // opens nothing: on 8443 only a caller with a client certificate from the admin CA gets as far as a request (the
      // ALB checks it in the TLS handshake), and on 443 the ALB answers admin paths with 403 before the gateway. While
      // adminApiPublic keeps them open on 443 they stay counted.
      const notAdminPath = props.adminApiPublic ? null : { notStatement: { statement: adminPath } };
      const exempt = [notAdmin, notAdminPath].filter((x): x is NonNullable<typeof x> => x !== null);
      const unauthScope = exempt.length ? { andStatement: { statements: [noBearer, ...exempt] } } : noBearer;
      const waf = new wafv2.CfnWebACL(this, 'GatewayWaf', {
        name: `${gatewayName}-waf`,
        scope: 'REGIONAL',
        defaultAction: { allow: {} },
        visibilityConfig: vis('waf'),
        rules: [
          { name: 'AwsIpReputation', priority: 0, overrideAction: { none: {} }, visibilityConfig: vis('ip-reputation'),
            statement: { managedRuleGroupStatement: { vendorName: 'AWS', name: 'AWSManagedRulesAmazonIpReputationList' } } },
          { name: 'AwsKnownBadInputs', priority: 1, overrideAction: { none: {} }, visibilityConfig: vis('known-bad-inputs'),
            statement: { managedRuleGroupStatement: { vendorName: 'AWS', name: 'AWSManagedRulesKnownBadInputsRuleSet' } } },
          ...(notAdmin ? [{ name: 'AdminApiAllowlist', priority: 2, action: { block: {} }, visibilityConfig: vis('admin-api'),
            statement: { andStatement: { statements: [adminPath, notAdmin] } } }] : []),
          { name: 'UnauthenticatedPerIp', priority: 3, action: { block: {} }, visibilityConfig: vis('unauth-rate'),
            statement: { rateBasedStatement: { limit: unauthLimit, evaluationWindowSec: 300, aggregateKeyType: 'IP', scopeDownStatement: unauthScope } } },
          { name: 'UnknownPath', priority: 4, action: enforce ? { block: {} } : { count: {} }, visibilityConfig: vis('unknown-path'),
            statement: { notStatement: { statement: { orStatement: { statements: knownRoutes } } } } },
          { name: 'UnauthenticatedPerIpStrict', priority: 5, action: enforce ? { block: {} } : { count: {} }, visibilityConfig: vis('unauth-rate-strict'),
            statement: { rateBasedStatement: { limit: strictLimit, evaluationWindowSec: 300, aggregateKeyType: 'IP', scopeDownStatement: unauthScope } } },
          { name: 'AwsAnonymousIp', priority: 6, overrideAction: enforce ? { none: {} } : { count: {} }, visibilityConfig: vis('anonymous-ip'),
            statement: { managedRuleGroupStatement: { vendorName: 'AWS', name: 'AWSManagedRulesAnonymousIpList',
              ruleActionOverrides: [{ name: 'HostingProviderIPList', actionToUse: { count: {} } }] } } },
        ],
      });
      new wafv2.CfnWebACLAssociation(this, 'GatewayWafAssociation', { resourceArn: fargate.loadBalancer.loadBalancerArn, webAclArn: waf.attrArn });
      // WAF logs: every request with the rules it matched (count-mode rules show under
      // nonTerminatingMatchingRules). The log group name must start with aws-waf-logs-. Credentials are
      // redacted so the logs never hold one: bearer tokens, session cookies, and x-api-key (the console's
      // admin read key reaches /v1/organizations/spend_limits that way; it was logged in clear before 2026-10-05 16:5xZ).
      const wafLogs = new logs.LogGroup(this, 'WafLogs', {
        logGroupName: `aws-waf-logs-${gatewayName}`, retention: logs.RetentionDays.ONE_MONTH, removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      new wafv2.CfnLoggingConfiguration(this, 'WafLogging', {
        resourceArn: waf.attrArn,
        // WAF wants the log group ARN without the trailing ":*".
        logDestinationConfigs: [cdk.Stack.of(this).formatArn({ service: 'logs', resource: 'log-group', resourceName: wafLogs.logGroupName, arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME })],
        redactedFields: [{ singleHeader: { Name: 'authorization' } }, { singleHeader: { Name: 'cookie' } }, { singleHeader: { Name: 'x-api-key' } }],
      });
    }

    // Client events: Claude Code's per-request OpenTelemetry events (api_request, tool_result,
    // …) and Claude Desktop's own, when gateway.yaml's telemetry.forward_to has `logs: true` for the collector. The
    // gateway relays them unchanged (it has no filter); the collector below keeps only what the Admin Center reads and
    // removes content fields, then writes them here. Ready whether or not logs are on: with them off the gateway tells
    // clients not to send any, so nothing arrives and nothing is billed. Kept as long as the gateway's audit log.
    // Plain strings (not the group's Ref) in the collector config and the grant, so both read as written; the tasks
    // depend on the stream below, so the collector never starts before its destination exists.
    const clientEventsGroupName = `/${gatewayName}/client-events`, clientEventsStream = 'claude-clients';
    const clientEvents = new logs.LogGroup(this, 'ClientEventsLogGroup', {
      logGroupName: clientEventsGroupName,
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      // Equality filters on these skip other events (CloudWatch indexes attributes.session.id itself): one person's
      // events stay a small read when thousands of people send them.
      fieldIndexPolicies: [new logs.FieldIndexPolicy({ fields: [
        'attributes.event.name', 'attributes.user.email', 'resource.attributes.user.email', 'attributes.user.id', 'resource.attributes.user.id',
        'resource.attributes.enduser.sub', 'attributes.request_id', 'attributes.prompt.id', 'attributes.tool_name', 'attributes.app.entrypoint',
      ] })],
    });
    const clientEventsStreamResource = new logs.LogStream(this, 'ClientEventsStream', { logGroup: clientEvents, logStreamName: clientEventsStream, removalPolicy: cdk.RemovalPolicy.DESTROY });
    // CloudWatch Logs' OTLP endpoint, signed with the task role, may write this one stream and nothing else.
    taskRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:PutLogEvents'],
      resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:${clientEventsGroupName}:log-stream:${clientEventsStream}`],
    }));

    // ── ADOT collector sidecar (OTLP receiver → CW native OTLP metrics and logs) ─────
    // Receives OTLP from the gateway on localhost:4318 and forwards to CloudWatch's
    // native OTLP endpoints using SigV4 via the task role.
    // Runs as a sidecar in the same task (no ALB listener, no extra SG).
    const adotConfig = [
      'extensions:',
      '  sigv4auth:',
      '    service: monitoring',
      `    region: ${this.region}`,
      '  sigv4auth/logs:',
      '    service: logs',
      `    region: ${this.region}`,
      'receivers:',
      '  otlp:',
      '    protocols:',
      '      http:',
      '        endpoint: 127.0.0.1:4318',
      'processors:',
      '  batch:',
      '    send_batch_size: 200',
      '    timeout: 10s',
      // Of Claude Code's events, only the five the Admin Center reads. Others, such as
      // assistant_response (response text when someone turns it on) or the raw API bodies, are dropped. Claude
      // Desktop's own records (another scope) pass: otlpDesktopLogLevel decides those, and they carry no content
      // unless otlpContentCapture is set.
      '  filter/client-events:',
      '    error_mode: ignore',
      '    logs:',
      '      log_record:',
      `        - 'instrumentation_scope.name == "com.anthropic.claude_code.events" and not IsMatch(attributes["event.name"], "^(user_prompt|api_request|api_error|tool_result|tool_decision)$")'`,
      // Content never reaches the log group, whatever a client or policy turns on: prompt text, response text, tool
      // inputs and parameters (Bash commands, file paths), and Desktop's workspace folders.
      '  attributes/no-content:',
      '    actions:',
      ...['prompt', 'prompt_text', 'response', 'tool_parameters', 'tool_input', 'workspace.host_paths'].map((k) => `      - { key: ${k}, action: delete }`),
      // A failed tool's full error message (with OTEL_LOG_TOOL_DETAILS) can quote a command or a path. api_error's
      // `error` (Overloaded, rate limited) is kept.
      '  attributes/no-tool-errors:',
      '    include:',
      '      match_type: strict',
      '      attributes:',
      '        - { key: event.name, value: tool_result }',
      '    actions:',
      '      - { key: error, action: delete }',
      'exporters:',
      '  otlp_http:', // ADOT 0.51 deprecates the otlphttp alias
      `    metrics_endpoint: https://monitoring.${this.region}.amazonaws.com/v1/metrics`,
      '    auth:',
      '      authenticator: sigv4auth',
      '    compression: gzip',
      '  otlp_http/logs:',
      `    logs_endpoint: https://logs.${this.region}.amazonaws.com/v1/logs`,
      '    headers:',
      `      x-aws-log-group: ${clientEventsGroupName}`,
      `      x-aws-log-stream: ${clientEventsStream}`,
      '    auth:',
      '      authenticator: sigv4auth/logs',
      '    compression: gzip',
      'service:',
      '  extensions: [sigv4auth, sigv4auth/logs]',
      '  pipelines:',
      '    metrics:',
      '      receivers: [otlp]',
      '      processors: [batch]',
      '      exporters: [otlp_http]',
      '    logs:',
      '      receivers: [otlp]',
      '      processors: [filter/client-events, attributes/no-content, attributes/no-tool-errors, batch]',
      '      exporters: [otlp_http/logs]',
    ].join('\n');
    fargate.taskDefinition.addContainer('otel-collector', {
      // ADOT Collector v0.51.0, pinned by digest like the tls-init container, so every
      // task runs the image this was tested with. Bump it on purpose (same digest in scripts/setup.sh).
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/aws-observability/aws-otel-collector@sha256:955e240b27d7fd3c7995fd937db4b963975948eb553f656d8c37a564e5b5e07d'),
      essential: false, // gateway continues if the collector crashes; telemetry is non-critical
      environment: { AOT_CONFIG_CONTENT: adotConfig },
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'otel', logGroup }),
      memoryReservationMiB: 128,
    });
    fargate.taskDefinition.node.addDependency(clientEventsStreamResource);

    // Health check → /healthz (liveness). Keeps replicas in rotation during a
    // Postgres blip; pointing it at /readyz would drain all replicas at once.
    // HTTPS to match the target protocol. Faster than the ALB defaults (30 s × 5): the
    // target group is replaced when its protocol changes, and the listener forwards to the new, empty group while
    // the first new task starts, so a quick healthy verdict keeps that window short.
    fargate.targetGroup.configureHealthCheck({
      protocol: elbv2.Protocol.HTTPS,
      path: '/healthz',
      healthyHttpCodes: '200',
      interval: cdk.Duration.seconds(10),
      timeout: cdk.Duration.seconds(5),
      healthyThresholdCount: 2,
      unhealthyThresholdCount: 3,
    });

    // ── Outputs ───────────────────────────────────────────────────────────────
    new cdk.CfnOutput(this, 'AlbDnsName', { value: fargate.loadBalancer.loadBalancerDnsName });
    new cdk.CfnOutput(this, 'PublicUrl', { value: publicUrl });
    new cdk.CfnOutput(this, 'OAuthRedirectUri', {
      value: `${publicUrl}/oauth/callback`,
      description: 'Register this redirect URI on your OIDC client',
    });
    new cdk.CfnOutput(this, 'TaskRoleArn', { value: taskRole.roleArn });
    // The Admin Center reads client events from here (its deploy.sh passes it on).
    new cdk.CfnOutput(this, 'ClientEventsLogGroupName', { value: clientEventsGroupName, description: 'Claude Code and Desktop events relayed by the gateway (telemetry.forward_to logs: true), without content' });
    new cdk.CfnOutput(this, 'RdsEndpoint', { value: db.dbInstanceEndpointAddress });
    new cdk.CfnOutput(this, 'CertFingerprintHint', {
      value: `openssl s_client -connect ${recordHost}:443 -servername ${recordHost} | openssl x509 -noout -fingerprint -sha256`,
      description: 'Run this to get the cert SHA-256 to publish to developers (the CLI pins it)',
    });
    // What the console needs to run its API inside this VPC (connectivity=internal only, so an
    // connectivity=public stack's template is unchanged). The console's deploy.sh reads these.
    if (consoleSg) {
      new cdk.CfnOutput(this, 'Connectivity', { value: connectivity, description: 'How the gateway is reached (internal: private load balancer)' });
      new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
      new cdk.CfnOutput(this, 'PrivateSubnetIds', {
        value: cdk.Fn.join(',', vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }).subnetIds),
        description: 'Private subnets with a NAT route, where the Admin Center API runs',
      });
      new cdk.CfnOutput(this, 'ConsoleSecurityGroupId', {
        value: consoleSg.securityGroupId,
        description: 'Security group for the Admin Center API; the load balancer admits it on 8443',
      });
    }
  }
}

/** An IPv4 CIDR as [first, last] address, or null when it isn't one. */
function parseCidr(cidr: string): [number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  if (!m) return null;
  const octets = m.slice(1, 5).map(Number);
  const bits = Number(m[5]);
  if (octets.some((o) => o > 255) || bits > 32) return null;
  const ip = octets.reduce((a, o) => a * 256 + o, 0);
  const size = 2 ** (32 - bits);
  const first = Math.floor(ip / size) * size;
  return [first, first + size - 1];
}

/** Fail synth with a clear message when a pass-2 required input is missing. */
function req(value: string | undefined, name: string): string {
  if (!value) {
    throw new Error(
      `Missing required context "${name}". For pass 2 deploy with: ` +
        `-c connectivity=public|internal -c publicUrl=... -c zoneName=... -c ingressCidr=... -c certArn=... ` +
        `(imported ACM cert for the gateway hostname). ` +
        `Or set imageReady=false for the pass-1 ECR-repo-only deploy.`,
    );
  }
  return value;
}
