// One lazily-created client per service. Credentials: profile for local dev, the Lambda execution
// role in the deployed stack. Calls are read-only except the writes the routes name (people, groups, caps, drafts,
// publish, builds); see README.
import { fromIni } from '@aws-sdk/credential-providers';
import { ACMClient } from '@aws-sdk/client-acm';
import { BedrockClient } from '@aws-sdk/client-bedrock';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { BudgetsClient } from '@aws-sdk/client-budgets';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { CodeBuildClient } from '@aws-sdk/client-codebuild';
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { CostExplorerClient } from '@aws-sdk/client-cost-explorer';
import { EC2Client } from '@aws-sdk/client-ec2';
import { ECRClient } from '@aws-sdk/client-ecr';
import { ECSClient } from '@aws-sdk/client-ecs';
import { ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { IAMClient } from '@aws-sdk/client-iam';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { PricingClient } from '@aws-sdk/client-pricing';
import { RDSClient } from '@aws-sdk/client-rds';
import { Route53Client } from '@aws-sdk/client-route-53';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { ServiceQuotasClient } from '@aws-sdk/client-service-quotas';
import { S3Client } from '@aws-sdk/client-s3';
import { WAFV2Client } from '@aws-sdk/client-wafv2';
import type { Settings } from './env.js';

type Ctor<T> = new (cfg: { region: string; credentials?: ReturnType<typeof fromIni> }) => T;

export class Aws {
  private cache = new Map<string, unknown>();
  constructor(private readonly s: Settings) {}

  private mk<T>(C: Ctor<T>, region = this.s.region): T {
    const key = `${C.name}:${region}`;
    let c = this.cache.get(key) as T | undefined;
    if (!c) {
      c = new C({ region, credentials: this.s.profile ? fromIni({ profile: this.s.profile }) : undefined });
      this.cache.set(key, c);
    }
    return c;
  }

  get acm() { return this.mk(ACMClient); }
  get bedrock() { return this.mk(BedrockClient); }
  get bedrockRuntime() { return this.mk(BedrockRuntimeClient); }
  get budgets() { return this.mk(BudgetsClient, 'us-east-1'); }
  get cfn() { return this.mk(CloudFormationClient); }
  get codebuild() { return this.mk(CodeBuildClient); }
  get cw() { return this.mk(CloudWatchClient); }
  get logs() { return this.mk(CloudWatchLogsClient); }
  get cognito() { return this.mk(CognitoIdentityProviderClient); }
  get ce() { return this.mk(CostExplorerClient, 'us-east-1'); }
  get ec2() { return this.mk(EC2Client); }
  get ecr() { return this.mk(ECRClient); }
  get ecs() { return this.mk(ECSClient); }
  get elb() { return this.mk(ElasticLoadBalancingV2Client); }
  get iam() { return this.mk(IAMClient, 'us-east-1'); }
  get lambda() { return this.mk(LambdaClient); }
  /** AWS Price List query API; served from us-east-1 for every region's prices. */
  get pricing() { return this.mk(PricingClient, 'us-east-1'); }
  get rds() { return this.mk(RDSClient); }
  get route53() { return this.mk(Route53Client, 'us-east-1'); }
  get secrets() { return this.mk(SecretsManagerClient); }
  get quotas() { return this.mk(ServiceQuotasClient); }
  get s3() { return this.mk(S3Client); }
  get waf() { return this.mk(WAFV2Client); }
}
