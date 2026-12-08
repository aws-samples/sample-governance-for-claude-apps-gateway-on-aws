import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ADDON_PARAM, SERVER_NAME, WebSearchStack, WebSearchStackProps } from '../lib/websearch-stack';

const POOL = 'us-east-1_TESTPOOL1';
const synth = (over: Partial<WebSearchStackProps> = {}, region = 'us-east-1') => {
  const app = new cdk.App();
  const stack = new WebSearchStack(app, 'T', { env: { account: '111111111111', region }, cognitoUserPoolId: POOL, allowedGroups: ['gw-test'], callbackPort: 53280, excludeDomains: [], ...over });
  return Template.fromStack(stack);
};

describe('WebSearchStack', () => {
  test('gateway is MCP with a Cognito JWT authorizer limited to the add-on client and the allowed groups', () => {
    synth().hasResourceProperties('AWS::BedrockAgentCore::Gateway', {
      ProtocolType: 'MCP',
      AuthorizerType: 'CUSTOM_JWT',
      AuthorizerConfiguration: { CustomJWTAuthorizer: {
        DiscoveryUrl: `https://cognito-idp.us-east-1.amazonaws.com/${POOL}/.well-known/openid-configuration`,
        AllowedClients: [{ Ref: Match.stringLikeRegexp('McpClient') }],
        CustomClaims: [{ InboundTokenClaimName: 'cognito:groups', InboundTokenClaimValueType: 'STRING_ARRAY',
          AuthorizingClaimMatchValue: { ClaimMatchOperator: 'CONTAINS_ANY', ClaimMatchValue: { MatchValueStringList: ['gw-test'] } } }],
      } },
    });
  });

  test('no group check when allowedGroups is empty', () => {
    const gw = Object.values(synth({ allowedGroups: [] }).findResources('AWS::BedrockAgentCore::Gateway'))[0] as { Properties: { AuthorizerConfiguration: { CustomJWTAuthorizer: Record<string, unknown> } } };
    expect(gw.Properties.AuthorizerConfiguration.CustomJWTAuthorizer.CustomClaims).toBeUndefined();
  });

  test('target is the web-search connector using the gateway role (Source is ConnectorId only: CFN rejects Version)', () => {
    synth().hasResourceProperties('AWS::BedrockAgentCore::GatewayTarget', {
      Name: 'web',
      CredentialProviderConfigurations: [{ CredentialProviderType: 'GATEWAY_IAM_ROLE' }],
      TargetConfiguration: { Mcp: { Connector: { Source: { ConnectorId: 'web-search' }, Configurations: [{ Name: 'WebSearch', ParameterValues: {} }] } } },
    });
  });

  test('exclude list is normalized, de-duplicated and set on the target', () => {
    synth({ excludeDomains: ['Pastebin.com', '*.ngrok.io', 'pastebin.com', 'file.io.'] }).hasResourceProperties('AWS::BedrockAgentCore::GatewayTarget', {
      TargetConfiguration: { Mcp: { Connector: { Configurations: [{ Name: 'WebSearch', ParameterValues: { domainFilter: { exclude: ['file.io', 'ngrok.io', 'pastebin.com'] } } }] } } },
    });
  });

  test('rejects a bad domain and more than 100 domains', () => {
    expect(() => synth({ excludeDomains: ['https://pastebin.com/x'] })).toThrow(/not a domain name/);
    expect(() => synth({ excludeDomains: Array.from({ length: 101 }, (_, i) => `d${i}.example.com`) })).toThrow(/allows 100/);
  });

  test('role can only invoke the regional web-search tool, and only AgentCore in this account can assume it', () => {
    const t = synth();
    t.hasResourceProperties('AWS::IAM::Policy', { PolicyDocument: { Statement: [{
      Action: 'bedrock-agentcore:InvokeWebSearch', Effect: 'Allow', Resource: 'arn:aws:bedrock-agentcore:us-east-1:aws:tool/web-search.v1', Sid: 'InvokeWebSearch',
    }] } });
    t.hasResourceProperties('AWS::IAM::Role', { AssumeRolePolicyDocument: { Statement: [Match.objectLike({
      Principal: { Service: 'bedrock-agentcore.amazonaws.com' },
      Condition: { StringEquals: { 'aws:SourceAccount': '111111111111' }, ArnLike: { 'aws:SourceArn': 'arn:aws:bedrock-agentcore:us-east-1:111111111111:gateway/*' } },
    })] } });
  });

  test('Cognito client is public, code flow only, localhost callback on the configured port', () => {
    synth({ callbackPort: 54000 }).hasResourceProperties('AWS::Cognito::UserPoolClient', {
      UserPoolId: POOL, GenerateSecret: false, AllowedOAuthFlows: ['code'], AllowedOAuthFlowsUserPoolClient: true,
      CallbackURLs: ['http://localhost:54000/callback'], SupportedIdentityProviders: ['COGNITO'],
      AllowedOAuthScopes: Match.arrayWith(['openid', 'email', 'profile']),
    });
  });

  test('the client gets a managed-login style, or Cognito serves no sign-in page for it', () => {
    synth().hasResourceProperties('AWS::Cognito::ManagedLoginBranding', {
      UserPoolId: POOL, ClientId: { Ref: Match.stringLikeRegexp('McpClient') }, UseCognitoProvidedValues: true,
    });
  });

  test('the MCP URL is a resource server, so the RFC 8707 resource parameter is accepted at /token', () => {
    synth().hasResourceProperties('AWS::Cognito::UserPoolResourceServer', {
      UserPoolId: POOL, Identifier: { 'Fn::GetAtt': ['Gateway', 'GatewayUrl'] },
    });
  });

  test('publishes the add-on parameter with Desktop and Claude Code entries', () => {
    const t = synth();
    const params = t.findResources('AWS::SSM::Parameter', { Properties: { Name: ADDON_PARAM } });
    const value = JSON.stringify(Object.values(params)[0]);
    for (const s of [SERVER_NAME, 'desktopEntry', 'cliEntry', 'callbackHost', 'localhost', 'authServerMetadataUrl', 'denyTools', 'WebSearch',
      'toolPolicy', 'web___WebSearch', 'allow', 'allowTools', 'mcp__aws-web-search__web___WebSearch', 'excludeDomains']) expect(value).toContain(s);
  });

  test('rejects a region without Web Search and a bad callback port', () => {
    expect(() => synth({}, 'us-west-2')).toThrow(/offered in/);
    expect(() => synth({ callbackPort: 80 })).toThrow(/callbackPort/);
  });
});
