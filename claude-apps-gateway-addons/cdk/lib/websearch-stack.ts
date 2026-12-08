import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';

/** Regions where the AgentCore Web Search connector is offered (AgentCore developer guide, Web Search Tool). */
export const WEB_SEARCH_REGIONS = ['us-east-1', 'eu-west-1', 'ap-northeast-1'];
/** Name of the managed MCP server in client policy. Not "websearch": Desktop already uses that for its built-in server. */
export const SERVER_NAME = 'aws-web-search';
/** Gateway target name. AgentCore prefixes tools with it, so the model sees `web___WebSearch`. */
export const TARGET_NAME = 'web';
/** The SSM parameter the console reads to discover this add-on. */
export const ADDON_PARAM = '/claude-apps/addons/websearch';
/** The tool as the model sees it, and as Claude Code names it in permission rules. */
export const TOOL_NAME = `${TARGET_NAME}___WebSearch`;
export const CLI_TOOL_RULE = `mcp__${SERVER_NAME}__${TOOL_NAME}`;
/** AgentCore caps each domain list at 100 entries. */
export const MAX_EXCLUDE_DOMAINS = 100;

export interface WebSearchStackProps extends cdk.StackProps {
  /** The gateway's Cognito pool. Users sign in to search with the same account they use for the gateway. */
  cognitoUserPoolId: string;
  /** Only members of these Cognito groups may search (checked by AgentCore on every call). Empty = anyone in the pool. */
  allowedGroups: string[];
  /** Loopback port the clients listen on for the OAuth redirect (http://localhost:<port>/callback). */
  callbackPort: number;
  /**
   * Root domains never returned in search results (a root domain covers its subdomains). Applied by AgentCore on every
   * call and hidden from the model; request-level filters can narrow but not lift it. Also published for the console,
   * which mirrors it into Claude Code's network deny list.
   */
  excludeDomains: string[];
}

/** A bare root domain as AgentCore expects it: lowercase, no scheme, path, port or wildcard. */
export function normalizeDomain(d: string): string {
  const v = d.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(v)) throw new Error(`excludeDomains: "${d}" is not a domain name (use example.com; subdomains are covered)`);
  return v;
}

/**
 * Web search add-on for the Claude apps gateway: an AgentCore Gateway with the AWS-managed Web Search connector,
 * signed in with the gateway's Cognito pool. Searches go from Claude Desktop / Claude Code straight to AgentCore;
 * nothing in ClaudeGatewayStack is touched. Clients get the server from the gateway's managed settings (a policy
 * edit in the console); this stack publishes the entries to use in ADDON_PARAM.
 */
export class WebSearchStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: WebSearchStackProps) {
    super(scope, id, props);
    const region = cdk.Stack.of(this).region;
    if (!cdk.Token.isUnresolved(region) && !WEB_SEARCH_REGIONS.includes(region))
      throw new Error(`Web Search is offered in ${WEB_SEARCH_REGIONS.join(', ')}; this stack targets ${region}`);
    if (!Number.isInteger(props.callbackPort) || props.callbackPort < 1024 || props.callbackPort > 65535)
      throw new Error(`callbackPort ${props.callbackPort} must be a whole number from 1024 to 65535`);
    const exclude = [...new Set(props.excludeDomains.map(normalizeDomain))].sort();
    if (exclude.length > MAX_EXCLUDE_DOMAINS) throw new Error(`excludeDomains has ${exclude.length} entries; AgentCore allows ${MAX_EXCLUDE_DOMAINS}`);

    const issuer = `https://cognito-idp.${region}.amazonaws.com/${props.cognitoUserPoolId}`;
    const redirectUri = `http://localhost:${props.callbackPort}/callback`;

    // Public client (PKCE, no secret): Desktop and Claude Code sign in on the user's machine. Cognito accepts http only for
    // localhost, so both clients are pointed at callbackHost localhost on a fixed port.
    const pool = cognito.UserPool.fromUserPoolId(this, 'GatewayPool', props.cognitoUserPoolId);
    const client = new cognito.UserPoolClient(this, 'McpClient', {
      userPool: pool,
      userPoolClientName: 'claude-addon-websearch',
      generateSecret: false,
      authFlows: {},
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: [redirectUri],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      accessTokenValidity: cdk.Duration.minutes(60),
      idTokenValidity: cdk.Duration.minutes(60),
      refreshTokenValidity: cdk.Duration.days(30),
      enableTokenRevocation: true,
      preventUserExistenceErrors: true,
    });
    // Managed login (v2) serves no sign-in page for a client without a style ("Login pages unavailable"). Start from
    // Cognito's defaults; the console's api/scripts/cognito-branding.mjs --apply restyles every client in the pool.
    new cognito.CfnManagedLoginBranding(this, 'McpClientLogin', {
      userPoolId: props.cognitoUserPoolId,
      clientId: client.userPoolClientId,
      useCognitoProvidedValues: true,
    });

    // Outbound: the gateway assumes this role to call the AWS-owned connector. It needs nothing else.
    const role = new iam.Role(this, 'GatewayRole', {
      description: 'AgentCore Gateway service role for the Claude web search add-on',
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:aws:bedrock-agentcore:${region}:${this.account}:gateway/*` },
        },
      }),
    });
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'InvokeWebSearch',
      actions: ['bedrock-agentcore:InvokeWebSearch'],
      // The regional form; the empty-region ARN is rejected (aws-samples/sample-agentcore-websearch-agent-skill).
      resources: [`arn:aws:bedrock-agentcore:${region}:aws:tool/web-search.v1`],
    }));

    // Inbound: Cognito access tokens issued to the add-on's client, optionally limited to some groups.
    const gateway = new agentcore.CfnGateway(this, 'Gateway', {
      name: 'claude-addon-websearch',
      description: 'Web search for Claude Desktop and Claude Code (Claude apps gateway add-on)',
      protocolType: 'MCP',
      authorizerType: 'CUSTOM_JWT',
      authorizerConfiguration: {
        customJwtAuthorizer: {
          discoveryUrl: `${issuer}/.well-known/openid-configuration`,
          allowedClients: [client.userPoolClientId],
          ...(props.allowedGroups.length ? {
            customClaims: [{
              inboundTokenClaimName: 'cognito:groups',
              inboundTokenClaimValueType: 'STRING_ARRAY',
              authorizingClaimMatchValue: { claimMatchOperator: 'CONTAINS_ANY', claimMatchValue: { matchValueStringList: props.allowedGroups } },
            }],
          } : {}),
        },
      },
      roleArn: role.roleArn,
    });

    // aws-cdk-lib's L1 predates connector targets, so the connector is set as a raw CloudFormation property.
    const target = new agentcore.CfnGatewayTarget(this, 'WebSearchTarget', {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      name: TARGET_NAME,
      description: 'AWS-managed Web Search connector',
      credentialProviderConfigurations: [{ credentialProviderType: 'GATEWAY_IAM_ROLE' }],
      targetConfiguration: { mcp: {} },
    });
    // CloudFormation's ConnectorSource accepts only ConnectorId (no Version), so the target runs the connector's resolved
    // version (1.2.0 in us-east-1 as of 2026-10, per GetGatewayTarget). AgentCore rejects parameter keys the resolved
    // version doesn't know, so a bad domainFilter fails the deploy rather than being ignored.
    target.addPropertyOverride('TargetConfiguration.Mcp', {
      Connector: {
        Source: { ConnectorId: 'web-search' },
        Configurations: [{ Name: 'WebSearch', ParameterValues: exclude.length ? { domainFilter: { exclude } } : {} }],
      },
    });
    // The role's policy must exist before the target is created (the target is validated against it).
    target.node.addDependency(role);

    const url = gateway.attrGatewayUrl;

    // MCP clients send RFC 8707 `resource=<MCP URL>` on /authorize and /token. Cognito accepts it on /authorize but the
    // code exchange fails (invalid_grant) unless the URL is a resource server in the pool; with one, the access token's
    // aud is the MCP URL. No custom scopes: the authorizer checks client_id and groups, not scopes.
    new cognito.CfnUserPoolResourceServer(this, 'McpResource', {
      userPoolId: props.cognitoUserPoolId,
      identifier: url,
      name: 'claude-addon-websearch',
    });
    // Policy entries for the console to drop into a draft. Desktop takes an array entry, Claude Code an object keyed by name.
    // toolPolicy "allow" pre-approves the search (read-only), as Desktop's built-in search was; without it every call prompts.
    const desktopEntry = {
      name: SERVER_NAME,
      transport: 'http',
      url,
      oauth: { clientId: client.userPoolClientId, scope: 'openid email profile', authorizationServer: [issuer], callbackHost: 'localhost', callbackPort: props.callbackPort },
      toolPolicy: { [TOOL_NAME]: 'allow' },
    };
    const cliEntry = {
      [SERVER_NAME]: {
        type: 'http',
        url,
        oauth: { clientId: client.userPoolClientId, callbackPort: props.callbackPort, authServerMetadataUrl: `${issuer}/.well-known/openid-configuration`, scopes: 'openid email profile' },
      },
    };
    new ssm.StringParameter(this, 'AddonParam', {
      parameterName: ADDON_PARAM,
      description: 'Claude apps gateway add-on: web search (read by the Admin Center)',
      stringValue: cdk.Stack.of(this).toJsonString({
        addon: 'websearch',
        version: 1,
        title: 'Web search (AgentCore)',
        region,
        mcpUrl: url,
        gatewayId: gateway.attrGatewayIdentifier,
        clientId: client.userPoolClientId,
        allowedGroups: props.allowedGroups,
        redirectUri,
        desktopEntry,
        cliEntry,
        // Turn off the built-in search, which Bedrock rejects (web_search_20250305 is not supported).
        denyTools: ['WebSearch'],
        // Claude Code permissions.allow entry that pre-approves the search, matching the Desktop toolPolicy.
        allowTools: [CLI_TOOL_RULE],
        excludeDomains: exclude,
      }),
    });

    new cdk.CfnOutput(this, 'McpUrl', { value: url });
    new cdk.CfnOutput(this, 'GatewayId', { value: gateway.attrGatewayIdentifier });
    new cdk.CfnOutput(this, 'ClientId', { value: client.userPoolClientId });
    new cdk.CfnOutput(this, 'RedirectUri', { value: redirectUri });
    new cdk.CfnOutput(this, 'AddonParameter', { value: ADDON_PARAM });
  }
}
