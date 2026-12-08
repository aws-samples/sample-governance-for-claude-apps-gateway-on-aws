// The previews' "what clients receive" against the gateway's own rules, read from the claude 2.1.309 binary (and the
// same in 2.1.284, 2026-10-30), and against what the live 2.1.309 gateway served the step-4 temp users
// (packaging/verify step4_deploy.py, out/upg/step4_previews.py). Each case names the rule or observation it encodes.
import { describe, expect, it } from 'vitest';
import { mergeDesktop, mergePolicy, normalize } from '../../src/core/config.js';
import { claudeCodePreview, desktopMcpOauth, desktopPreview } from '../../src/core/derive.js';

type D = Record<string, unknown>;

describe('a role policy over the catch-all base (gateway merge)', () => {
  it('permissions: deny and ask are unions; a list neither sets stays unset (live: Testers got no ask)', () => {
    expect(mergePolicy({ permissions: { deny: ['WebFetch'] } }, { permissions: { deny: ['WebSearch'], allow: ['Read'] } }))
      .toEqual({ permissions: { deny: ['WebFetch', 'WebSearch'], allow: ['Read'] } });
    expect(mergePolicy({ permissions: { ask: ['Bash'] } }, { permissions: { ask: ['Bash', 'Edit'] } })).toEqual({ permissions: { ask: ['Bash', 'Edit'] } });
  });
  it('an empty list on either side stays as []; allow is replaced, not merged', () => {
    expect(mergePolicy({ permissions: { ask: [], allow: ['Read'] } }, { permissions: { allow: ['Grep'] } })).toEqual({ permissions: { ask: [], allow: ['Grep'] } });
  });
  it('no permissions on either side adds none', () => {
    expect(mergePolicy({ availableModels: ['a'] }, { enforceAvailableModels: true })).toEqual({ availableModels: ['a'], enforceAvailableModels: true });
  });
  it('env, modelOverrides and skillOverrides merge key by key only when both are maps', () => {
    expect(mergePolicy({ env: { A: '1', B: '1' }, modelOverrides: { x: 1 } }, { env: { B: '2' }, modelOverrides: { y: 2 } }))
      .toEqual({ env: { A: '1', B: '2' }, modelOverrides: { x: 1, y: 2 } });
    expect(mergePolicy({ skillOverrides: { s: 'on' } }, {})).toEqual({ skillOverrides: { s: 'on' } });
  });
  it('disabledMcpjsonServers, deniedMcpServers, blockedMarketplaces and deniedModels are unions, each entry once', () => {
    expect(mergePolicy({ deniedModels: ['a', 'b'], deniedMcpServers: [{ serverName: 'x' }] }, { deniedModels: ['b', 'c'], deniedMcpServers: [{ serverName: 'x' }, { serverName: 'y' }], blockedMarketplaces: [] }))
      .toEqual({ deniedModels: ['a', 'b', 'c'], deniedMcpServers: [{ serverName: 'x' }, { serverName: 'y' }], blockedMarketplaces: [] });
  });
  it('hooks merge by event, each event\'s list the union', () => {
    const h = (cmd: string) => ({ matcher: '*', hooks: [{ type: 'command', command: cmd }] });
    expect(mergePolicy({ hooks: { PreToolUse: [h('a')] } }, { hooks: { PreToolUse: [h('b'), h('a')], Stop: [h('c')] } }))
      .toEqual({ hooks: { PreToolUse: [h('a'), h('b')], Stop: [h('c')] } });
  });
  it('other keys: the role\'s value replaces the base\'s', () => {
    expect(mergePolicy({ availableModels: ['a', 'b'], sandbox: { enabled: true } }, { availableModels: ['c'] })).toEqual({ availableModels: ['c'], sandbox: { enabled: true } });
  });
});

describe('a role desktop overlay over the base (gateway merge)', () => {
  it('builtinToolPolicy: base entries, then the role\'s, then any base value other than allow wins again', () => {
    expect(mergeDesktop({ builtinToolPolicy: { Bash: 'allow', Read: 'ask' } }, { builtinToolPolicy: { Read: 'allow', Write: 'ask' } }))
      .toEqual({ builtinToolPolicy: { Bash: 'allow', Read: 'ask', Write: 'ask' } });
  });
  it('builtinToolPolicy on one side only is kept as written (an allow entry too)', () => {
    expect(mergeDesktop({ builtinToolPolicy: { Bash: 'allow' } }, { chatTabEnabled: true })).toEqual({ builtinToolPolicy: { Bash: 'allow' }, chatTabEnabled: true });
  });
  it('disabledBuiltinTools is the union when both are lists of strings; otherwise the role\'s value replaces', () => {
    expect(mergeDesktop({ disabledBuiltinTools: ['A', 'B'] }, { disabledBuiltinTools: ['B', 'C'] })).toEqual({ disabledBuiltinTools: ['A', 'B', 'C'] });
    expect(mergeDesktop({ disabledBuiltinTools: ['A'] }, {})).toEqual({ disabledBuiltinTools: ['A'] });
  });
});

describe('managedMcpServers[].oauth as Claude Desktop reads it (gateway-bundled schema)', () => {
  const issuer = ['https://cognito-idp.us-east-1.amazonaws.com/us-east-1_EXAMPLE61'];
  it('a pre-registered client with an authorization server → byo, found via the issuer (live: aws-web-search)', () => {
    expect(desktopMcpOauth({ clientId: '5b29', scope: 'openid email profile', authorizationServer: issuer, callbackHost: 'localhost', callbackPort: 53280 }))
      .toEqual({ clientId: '5b29', scope: 'openid email profile', authorizationServer: issuer, callbackHost: 'localhost', callbackPort: 53280, mode: 'byo', asSelection: { via: 'issuer', authorizationServer: issuer } });
  });
  it('true, {} or an empty scope → dynamic client registration', () => {
    expect(desktopMcpOauth(true)).toEqual({ mode: 'dcr' });
    expect(desktopMcpOauth({})).toEqual({ mode: 'dcr' });
    expect(desktopMcpOauth({ scope: '  ' })).toEqual({ mode: 'dcr' });
  });
  it('only scope settings → byo found through the server\'s protected-resource metadata', () => {
    expect(desktopMcpOauth({ scope: 'mcp.read' })).toEqual({ scope: 'mcp.read', mode: 'byo', asSelection: { via: 'prm' } });
  });
  it('tenant, then explicit endpoints, decide how the authorization server is found', () => {
    expect(desktopMcpOauth({ clientId: 'c', tenantId: 't', scope: 's', authorizationServer: issuer })).toMatchObject({ mode: 'byo', asSelection: { via: 'tenant', tenantId: 't' } });
    expect(desktopMcpOauth({ clientId: 'c', authorizationUrl: 'https://a', tokenUrl: 'https://t' })).toMatchObject({ mode: 'byo', asSelection: { via: 'explicit', authorizationUrl: 'https://a', tokenUrl: 'https://t' } });
  });
  it('a written asSelection is recomputed, null entries dropped, the client id trimmed; an explicit mode is kept', () => {
    expect(desktopMcpOauth({ clientId: ' c ', asSelection: { via: 'prm' }, tenantId: null, authorizationServer: issuer }))
      .toEqual({ clientId: 'c', authorizationServer: issuer, mode: 'byo', asSelection: { via: 'issuer', authorizationServer: issuer } });
    expect(desktopMcpOauth({ mode: 'hosted', authorizationServer: issuer })).toEqual({ mode: 'hosted', authorizationServer: issuer, asSelection: { via: 'issuer', authorizationServer: issuer } });
  });
  it('false or null removes the key', () => {
    expect(desktopMcpOauth(false)).toBeUndefined();
    expect(desktopMcpOauth(null)).toBeUndefined();
  });
});

// The live shape of this deployment's Testers policy (gateway.yaml 6rLHEZSp…, trimmed): a desktop web-search MCP
// server with a pre-registered client, a cli permissions block without ask, OTLP forwarding on.
const LIVE = `listen:
  public_url: https://gw.example.com
upstreams:
  - { provider: bedrock, name: bedrock, region: us-east-1, auth: {} }
telemetry:
  forward_to: [ { url: "http://localhost:4318", metrics: true } ]
auto_include_builtin_models: false
managed:
  policies:
    - match: { groups: [ gw-test ] }
      desktop:
        managedMcpServers:
          - name: aws-web-search
            transport: http
            url: https://websearch.example.com/mcp
            oauth:
              clientId: exampleclient33bc86f75f8da
              scope: openid email profile
              authorizationServer: [ "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_EXAMPLE61" ]
              callbackHost: localhost
              callbackPort: 53280
            toolPolicy: { web___WebSearch: allow }
      cli:
        permissions:
          deny: [ "WebFetch(domain:*.ngrok.io)" ]
          allow: [ mcp__aws-web-search__web___WebSearch ]
    - match: {}
      serve_to_desktop: true
      cli:
        availableModels: [ claude-haiku-4-5 ]
      desktop:
        chatTabEnabled: true
models:
  - { id: claude-haiku-4-5, label: Claude Haiku 4.5, upstream_model: { bedrock: us.anthropic.claude-haiku-4-5-20251001-v1:0 } }
`;

describe('the previews of the live Testers policy against what 2.1.309 served', () => {
  const cfg = normalize(LIVE, 'file');
  it('Claude Code settings: no permissions.ask (neither the base nor Testers sets one)', () => {
    const perms = (claudeCodePreview(cfg, cfg.policies[0]) as D).permissions as D;
    expect(perms).toEqual({ deny: ['WebFetch(domain:*.ngrok.io)'], allow: ['mcp__aws-web-search__web___WebSearch'] });
  });
  it('Desktop: the web-search server\'s oauth carries mode byo and asSelection via the issuer', () => {
    const d = desktopPreview(cfg, cfg.policies[0], '2.1.309')!;
    expect((d.managedMcpServers as D[])[0]).toEqual({
      name: 'aws-web-search', transport: 'http', url: 'https://websearch.example.com/mcp',
      oauth: { clientId: 'exampleclient33bc86f75f8da', scope: 'openid email profile', authorizationServer: ['https://cognito-idp.us-east-1.amazonaws.com/us-east-1_EXAMPLE61'], callbackHost: 'localhost', callbackPort: 53280, mode: 'byo', asSelection: { via: 'issuer', authorizationServer: ['https://cognito-idp.us-east-1.amazonaws.com/us-east-1_EXAMPLE61'] } },
      toolPolicy: { web___WebSearch: 'allow' },
    });
  });
  it('Desktop: OTLP attributes in the gateway\'s order, enduser.id included, before the model list', () => {
    const d = desktopPreview(cfg, cfg.policies[0], '2.1.309')!;
    expect(Object.keys(d.otlpResourceAttributes as D)).toEqual(['enduser.id', 'user.email', 'user.groups', 'enduser.sub']);
    expect(Object.keys(d).slice(0, 7)).toEqual(['inferenceProvider', 'inferenceGatewayBaseUrl', 'inferenceCredentialKind', 'otlpEndpoint', 'otlpProtocol', 'otlpResourceAttributes', 'inferenceModels']);
  });
});
