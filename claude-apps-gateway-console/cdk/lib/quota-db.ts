// The quota database: Aurora Serverless v2
// PostgreSQL in the gateway's VPC, reached only through the RDS Data API, so no function joins the VPC for it and the
// cluster's security group admits nothing. Pauses after an idle window (min 0 ACU; the admin changes the window in
// Settings › Database through the settings function, the only holder of rds:ModifyDBCluster). RDS manages and rotates
// the master password in Secrets Manager. A custom resource applies the schema on every deploy.
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';

export interface QuotaDatabaseProps {
  vpc: ec2.IVpc;
  /** Two or more private subnets in different Availability Zones. */
  subnets: ec2.ISubnet[];
  /** Highest capacity the cluster scales to (ACU). Default 2. */
  maxAcu?: number;
  logRetention: logs.RetentionDays;
  /** Prefix of the cluster identifier (the gateway's name): `<prefix>-console-quota`. */
  namePrefix: string;
}

export const DB_NAME = 'console';
export const DB_ENGINE = rds.AuroraPostgresEngineVersion.VER_16_13;   // auto-pause needs Aurora PostgreSQL 16.3 or later
const API = path.join(__dirname, '../../api');
const bundling: nodejs.BundlingOptions = { format: nodejs.OutputFormat.ESM, target: 'node24', minify: true, sourceMap: false, mainFields: ['module', 'main'], bundleAwsSDK: true,
  banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" };

export class QuotaDatabase extends Construct {
  readonly cluster: rds.DatabaseCluster;
  readonly secretArn: string;
  readonly settingsFn: nodejs.NodejsFunction;
  /** The schema migrations; code that reads new columns depends on it, so a deploy updates the
   *  schema before the functions that use it. */
  readonly migrations: cdk.CustomResource;

  constructor(scope: Construct, id: string, props: QuotaDatabaseProps) {
    super(scope, id);
    if (props.subnets.length < 2) throw new Error(`The quota database needs two private subnets in the gateway VPC (found ${props.subnets.length})`);
    const maxAcu = props.maxAcu ?? 2;
    if (!(maxAcu >= 1 && maxAcu <= 256)) throw new Error(`quotaDbMaxAcu ${maxAcu} must be between 1 and 256`);

    // Nothing connects over the network: the Data API reaches the cluster from inside Aurora.
    const sg = new ec2.SecurityGroup(this, 'SecurityGroup', { vpc: props.vpc, allowAllOutbound: false, description: 'Admin Center quota database: no inbound rules (RDS Data API only)' });
    // The Data API takes only scram-sha-256 passwords on Aurora PostgreSQL 14 and later (Data API limitations).
    const params = new rds.ParameterGroup(this, 'Params', { engine: rds.DatabaseClusterEngine.auroraPostgres({ version: DB_ENGINE }), parameters: { password_encryption: 'scram-sha-256' } });
    // The cluster's PostgreSQL log group, created here with a retention so RDS writes into it (cloudwatchLogsRetention
    // would add a log-retention Lambda instead). Needs a known cluster identifier.
    const clusterId = `${props.namePrefix}-console-quota`.toLowerCase();
    const pgLogs = new logs.LogGroup(this, 'PostgresLogs', { logGroupName: `/aws/rds/cluster/${clusterId}/postgresql`, retention: props.logRetention, removalPolicy: cdk.RemovalPolicy.DESTROY });
    this.cluster = new rds.DatabaseCluster(this, 'Cluster', {
      clusterIdentifier: clusterId,
      engine: rds.DatabaseClusterEngine.auroraPostgres({ version: DB_ENGINE }),
      writer: rds.ClusterInstance.serverlessV2('Writer', { publiclyAccessible: false, autoMinorVersionUpgrade: true }),
      serverlessV2MinCapacity: 0, serverlessV2MaxCapacity: maxAcu, serverlessV2AutoPauseDuration: cdk.Duration.hours(1),
      enableDataApi: true,
      manageMasterUserPassword: true,
      credentials: { username: 'console_admin' } as rds.Credentials,
      defaultDatabaseName: DB_NAME,
      parameterGroup: params,
      vpc: props.vpc, vpcSubnets: { subnets: props.subnets }, securityGroups: [sg],
      storageEncrypted: true, deletionProtection: true, backup: { retention: cdk.Duration.days(7) },
      cloudwatchLogsExports: ['postgresql'],
      removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
      copyTagsToSnapshot: true,
    });
    this.cluster.node.addDependency(pgLogs);
    this.secretArn = this.cluster.secret!.secretArn;

    // Schema migrations on every create and update; a changed migrations file is a new hash, so CloudFormation calls it.
    const migrateLogs = new logs.LogGroup(this, 'MigrateLogs', { retention: props.logRetention, removalPolicy: cdk.RemovalPolicy.DESTROY });
    const migrateFn = new nodejs.NodejsFunction(this, 'MigrateFn', {
      entry: path.join(API, 'src/db-migrate.ts'), handler: 'handler', runtime: lambda.Runtime.NODEJS_24_X, architecture: lambda.Architecture.ARM_64,
      memorySize: 256, timeout: cdk.Duration.minutes(5), logGroup: migrateLogs,
      projectRoot: API, depsLockFilePath: path.join(API, 'package-lock.json'), bundling,
      description: 'Admin Center: apply the quota database schema (Data API)',
    });
    this.cluster.grantDataApiAccess(migrateFn);
    const hash = createHash('sha256').update(readFileSync(path.join(API, 'src/core/quota/migrations.ts'))).digest('hex').slice(0, 16);
    const migrations = this.migrations = new cdk.CustomResource(this, 'Migrations', {
      serviceToken: new cr.Provider(this, 'MigrateProvider', { onEventHandler: migrateFn }).serviceToken,
      properties: { ClusterArn: this.cluster.clusterArn, SecretArn: this.secretArn, Database: DB_NAME, Hash: hash },
    });
    migrations.node.addDependency(this.cluster);

    // Pause window: the only function that may call ModifyDBCluster, on this cluster only.
    const settingsLogs = new logs.LogGroup(this, 'SettingsLogs', { retention: props.logRetention, removalPolicy: cdk.RemovalPolicy.DESTROY });
    this.settingsFn = new nodejs.NodejsFunction(this, 'SettingsFn', {
      entry: path.join(API, 'src/db-settings.ts'), handler: 'handler', runtime: lambda.Runtime.NODEJS_24_X, architecture: lambda.Architecture.ARM_64,
      memorySize: 256, timeout: cdk.Duration.seconds(30), logGroup: settingsLogs,
      projectRoot: API, depsLockFilePath: path.join(API, 'package-lock.json'), bundling,
      environment: { CONSOLE_DB_CLUSTER_ID: this.cluster.clusterIdentifier },
      description: 'Admin Center: set the quota database pause window (ModifyDBCluster, scaling only)',
    });
    this.settingsFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['rds:DescribeDBClusters', 'rds:ModifyDBCluster'], resources: [this.cluster.clusterArn] }));
  }

  /** Data API access (rds-data on this cluster, read of its master secret) for a function that uses the database. */
  grantData(grantee: iam.IGrantable): void { this.cluster.grantDataApiAccess(grantee); }

  /** The environment a function needs to reach the database through the Data API. */
  env(): Record<string, string> {
    return { CONSOLE_QUOTA_REQUESTS: 'true', CONSOLE_DB_CLUSTER_ARN: this.cluster.clusterArn, CONSOLE_DB_SECRET_ARN: this.secretArn, CONSOLE_DB_NAME: DB_NAME };
  }
}
