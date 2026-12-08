# Claude apps gateway add-ons

> **Sample code, not for production use as is: add-ons to [`../claude-apps-gateway`](../claude-apps-gateway) and
> [`../claude-apps-gateway-console`](../claude-apps-gateway-console).** Each deploys the working feature its section
> describes. Test, secure and adapt them to your own requirements before you use them with production accounts or
> data. AWS bills web search per query (AgentCore pricing) and the guardrail per check (Amazon Bedrock
> Guardrails pricing). [Removing the add-ons](#removing-the-add-ons) deletes them. See the
> [Disclaimer](#disclaimer).
>
> This is sample code, for non-production usage. You should work with your security and legal teams to meet your organizational security, regulatory and compliance requirements before deployment. The guardrail add-on screens prompts for protected health information (PHI); it is one control, not a compliance program.

Opt-in features that sit beside the gateway and the Admin Center. Each add-on is its own CloudFormation stack. None of them changes `ClaudeGatewayStack` or `ClaudeConsoleStack`: an add-on reaches users only as entries in a gateway policy, which the Admin Center edits and publishes like any other policy change.

Each add-on publishes one SSM parameter, `/claude-apps/addons/<name>`, holding the policy entries the Admin Center needs.

## websearch

Web search for Claude Desktop and Claude Code, served from your AWS account. It uses the AWS-managed [AgentCore Web Search connector](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-target-connector-web-search-tool.html): queries stay inside AWS and no third-party search provider is involved.

```
Desktop / Claude Code ──OAuth (gateway's Cognito pool)──► AgentCore Gateway ──► Web Search connector
        │                                                  (claude-addon-websearch)
        └── chat: /v1/messages ──► Claude gateway ──► Bedrock   (unchanged)
```

The stack contains:

- An AgentCore Gateway (MCP). It accepts Cognito access tokens from the add-on's client only, optionally limited to some Cognito groups.
- A Web Search target, with tools exposed as `web___WebSearch`.
- An IAM role that can call only `bedrock-agentcore:InvokeWebSearch`.
- A public Cognito app client (PKCE) in the gateway's pool, with the callback `http://localhost:<port>/callback`. Two more Cognito resources make the clients' sign-in work:
  - A managed-login style for that client. Without one, managed login (v2) shows "Login pages unavailable".
  - A resource server whose identifier is the MCP URL. MCP clients send RFC 8707 `resource=<MCP URL>`, and Cognito fails the code exchange with `invalid_grant` unless that URL is registered. With it registered, the access token's `aud` is the MCP URL.
- The SSM parameter `/claude-apps/addons/websearch` with:
  - `desktopEntry` (for `desktop.managedMcpServers`);
  - `cliEntry` (for `cli.managedMcpServers`);
  - `denyTools: ["WebSearch"]`.

It's available in us-east-1, eu-west-1 and ap-northeast-1. AWS bills each query; see AgentCore pricing.

### Deploy

```bash
cp .env.example .env          # set COGNITO_USER_POOL_ID; optionally WEBSEARCH_ALLOWED_GROUPS
scripts/deploy.sh websearch diff
scripts/deploy.sh websearch deploy
```

### Blocked domains

`WEBSEARCH_EXCLUDE_DOMAINS` sets the target's admin exclude list: root domains (a root domain covers its subdomains, up to 100 entries) that never appear in search results. AgentCore applies it on every call, the model can't see it, and request-level filters can't lift it.

The target runs the connector version AgentCore resolves (1.2.0 here). CloudFormation's connector source has no version field.

### Turn it on for a policy

In the Admin Center, edit the policy's draft:

1. `desktop.managedMcpServers`: add `desktopEntry`. It includes `toolPolicy: {web___WebSearch: allow}`, so searches aren't prompted, like the built-in search.
2. `cli.managedMcpServers`: add `cliEntry` under its key.
3. `cli.permissions`:
   - `allow`: add the `allowTools` entry (`mcp__aws-web-search__web___WebSearch`).
   - `deny`: add `WebSearch`. The Admin Center carries bare denies to Desktop's `disabledBuiltinTools`.
4. Page fetch (optional):
   - Desktop: `desktop.coworkEgressAllowedHosts`. `*` allows all hosts. It's an allowlist only, with no deny form.
   - Claude Code: mirror `excludeDomains` into `cli.sandbox.network.deniedDomains` and `WebFetch(domain:…)` denies, each as `d` and `*.d`.

   A deny list keeps known paste, file-drop and tunnel sites out. It doesn't stop exfiltration to a domain an attacker controls.

Then run check, publish and build, and deploy the gateway image. On first use, each person signs in once with their gateway account.

Read the entries with:

```bash
aws ssm get-parameter --name /claude-apps/addons/websearch --query Parameter.Value --output text | jq
```

Search results carry source URLs. AgentCore's terms require citations to be shown to users.

### Remove

Take the entries out of every policy and publish. Then run `scripts/deploy.sh websearch destroy`.

## guardrail

A Bedrock guardrail enforced at account level on every Claude model in the region. The gateway can't attach a guardrail per request, so Bedrock applies it to every `InvokeModel`, `Converse` and streaming call from the account. Claude Code and Claude Desktop users can't skip it.

What it blocks:
- **PHI on input:** the request is blocked before it reaches the model.
  - Default identifiers: SSN, ITIN, passport, driver ID, CA/UK health numbers, US bank account, card number.
  - The Medicare Beneficiary ID pattern.
  - `GUARDRAIL_PII_TYPES` adds more, for example NAME, EMAIL, PHONE, ADDRESS, AGE after a false-positive trial.
  - `GUARDRAIL_REGEXES` adds `name=regex` patterns such as your MRN format.
- **Denied topics**, in prompts and in answers:
  - Stock recommendations: personal investment advice only, not software that handles market data.
  - Politics.
- **Not scanned:** the system prompt. Claude Code sends a large one on every turn. Every message is scanned, including file contents and tool results.

What users see:
- The request returns HTTP 200 with the blocked message as the answer (`stop_reason: end_turn`). It's the same when streaming and when tools are involved.
- A tool call is never made from a blocked request.
- Blocks show in CloudWatch `AWS/Bedrock/Guardrails` (`InvocationsIntervened`, by policy type and input or output).

### Safeguard tier

The denied topics run on the **Standard** tier by default (`GUARDRAIL_TIER=STANDARD`).
- **Why Standard:** the Classic tier's topic check fails on any prompt over 200 text units (a text unit is up to 1,000 characters). Long Claude Code sessions pass that, and 1M-token context makes it routine. Standard also handles code (comments, names, strings) and many languages; Classic covers English, French and Spanish.
- **What it changes:** Standard uses [cross-Region inference](https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails-cross-region.html). Bedrock evaluates prompts and answers in any Region of the guardrail profile's geography; the guardrail itself stays in `AWS_REGION`. From us-east-1, profile `us.guardrail.v1:0` routes to us-east-1, us-east-2 and us-west-2. The deploy script picks the narrowest profile for your Region (`GUARDRAIL_PROFILE` overrides it); see [supported Regions](https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails-cross-region-support.html).
- **Latency and cost:** cross-Region inference has no extra charge. Measured from us-east-1 on this add-on's guardrail (median of 3 `ApplyGuardrail` calls): Standard added about 200 ms on a 1,000-character prompt (444 against 236 ms) and nothing measurable from 10,000 to 100,000 characters (about 1.1–1.5 s on either tier).
- **Stay on Classic** (`GUARDRAIL_TIER=CLASSIC`) if prompts and answers may not leave `AWS_REGION`, and accept that long prompts fail the topic check.
- **Already deployed on Classic?** The next deploy moves the guardrail to Standard unless `.env` sets `GUARDRAIL_TIER=CLASSIC`. With that set, the guardrail and its version stay exactly as they are; the deploy only adds the profile grant.

### Which models are guarded

By default (`GUARDRAIL_SCOPE=gateway`) enforcement covers exactly the Claude models the gateway serves, so other products in the account that call Claude are left alone. Account-level enforcement checks every call to the listed models, whoever makes it, and refuses callers that can't apply the guardrail (AccessDenied on `bedrock:ApplyGuardrail`).
- **Where the list comes from:** the deploy script reads the gateway's saved `gateway.yaml` and resolves each catalog model's `upstream_model` (inference profile or model ID) to its Bedrock foundation models:
  - with the Admin Center: its config bucket, both the latest version and the version the running gateway was built from;
  - without it: `../claude-apps-gateway/cdk/gateway.yaml`, or `GATEWAY_CONFIG=<file or s3:// URI>[,…]`.
- **When it can't tell:** if the gateway also serves its built-in models (`auto_include_builtin_models` isn't `false`) or a catalog model has no `upstream_model`, the script enforces on every Claude model instead, and says so.
- **Other choices:** `GUARDRAIL_SCOPE=all` enforces on every Anthropic model in the Region (every Claude caller in the account must then be able to apply the guardrail). `GUARDRAIL_MODELS=<id>,…` sets the list outright.
- **Keep it current:** after you add a model to the gateway's catalog, run `scripts/deploy.sh guardrail deploy` again before deploying the gateway. Until then, calls to the new model work but aren't checked. The Admin Center flags this: Add model shows a guardrail warning, and the Security page's guardrail panel lists any catalog model that isn't checked.

### Deploy

1. Choose the tier (above) and the scope (`GUARDRAIL_SCOPE`, default `gateway`) in `.env`. Leave `GUARDRAIL_ENFORCE=false` for now.
2. Create the guardrail and the caller grants, without enforcement:
   ```bash
   GUARDRAIL_ENFORCE=false scripts/deploy.sh guardrail deploy
   ```
3. Find every role in the account that calls one of the guarded models (step 2 printed them; CloudTrail's `InvokeModel*` and `Converse*` events show who calls what), and check each one can apply the guardrail (step 2 printed the guardrail ARN; the profile ARNs are in the next section). Every result must be `allowed`:
   ```bash
   aws iam simulate-principal-policy --policy-source-arn <role-arn> --action-names bedrock:ApplyGuardrail \
     --resource-arns <guardrail-arn> <each guardrail-profile-arn> \
     --query 'EvaluationResults[0].ResourceSpecificResults[].[EvalResourceName,EvalResourceDecision]' --output text
   ```
4. Turn enforcement on:
   ```bash
   GUARDRAIL_ENFORCE=true scripts/deploy.sh guardrail deploy
   ```

Run `scripts/deploy.sh guardrail diff` first whenever you change a setting. A change to the tier, profile, PII types, patterns, topics or messages creates a new guardrail version; enforcement moves to it in the same deploy.

### Who needs access

Once enforcement is on, every role that calls a guarded model in the account and Region needs `bedrock:ApplyGuardrail`, or its calls fail with AccessDenied:
- On the guardrail: `arn:aws:bedrock:<region>:<account>:guardrail/<id>` and its versions (`…/<id>:*`).
- On the Standard tier, also on the guardrail profile in each Region it routes to: `arn:aws:bedrock:<each destination region>:<account>:guardrail-profile/<profile-id>`. See [cross-Region guardrail permissions](https://docs.aws.amazon.com/bedrock/latest/userguide/guardrail-profiles-permissions.html).

The stack grants both to each role in `GUARDRAIL_CALLER_ROLES`, as a separate policy it owns (the roles' own policies are untouched). By default those are the gateway task role and the Admin Center API role. It grants the profile on either tier, so switching from Classic to Standard never leaves a caller short.
- A guardrail resource policy can't grant this account-wide; Bedrock only accepts organization-scoped wildcard principals.
- Another caller of a guarded model in the account (another app, a notebook role) needs the same two grants in its own policy, or a place in `GUARDRAIL_CALLER_ROLES`. Its calls are then checked by this guardrail too, and a blocked call returns the blocked message as an ordinary answer, so make sure that app can handle it. Callers of other Claude models aren't affected with the default scope.
- Better still, run the gateway in its own account.

### Remove

`scripts/deploy.sh guardrail destroy` removes enforcement, the grants and the guardrail.

## Static checks

`cd cdk && npm test` includes the cdk-nag AWS Solutions rules on both stacks and fails on any finding without a
written reason; the reasons are in `cdk/lib/nag.ts`. To run them on your own settings, add `-c nag=true` to
`cdk synth`.

## Removing the add-ons

To remove one add-on and keep the rest, use its **Remove** section above. To remove the whole
solution, remove both add-ons **first**, before the Admin Center and the gateway: the guardrail stack
attaches policies to the gateway's task role and the Admin Center's API role, and CloudFormation can't
delete a role that another stack's policy is attached to.

`scripts/deploy.sh guardrail destroy` reads the gateway's stack for its settings and asks you to
confirm. Deleting the stacks directly needs neither, and took about 30 seconds each in a test
teardown:

```bash
export AWS_REGION=us-east-1
for s in ClaudeAddonGuardrail ClaudeAddonWebSearch; do
  aws cloudformation delete-stack --stack-name "$s"
  aws cloudformation wait stack-delete-complete --stack-name "$s"
done
```

Each stack takes its SSM parameter and IAM pieces with it, plus the guardrail (guardrail) or the
AgentCore gateway and its Cognito app client (web search).
Then continue with the Admin Center's [teardown](../claude-apps-gateway-console/docs/teardown.md) and the
gateway's [teardown](../claude-apps-gateway/docs/teardown.md).

## Disclaimer

The sample code; software libraries; command line tools; proofs of concept; templates; or other related technology (including any of the foregoing that are provided by our personnel) is provided to you as AWS Content under the AWS Customer Agreement, or the relevant written agreement between you and AWS (whichever applies). You should not use this AWS Content in your production accounts, or on production or other critical data. You are responsible for testing, securing, and optimizing the AWS Content, such as sample code, as appropriate for production grade use based on your specific quality control practices and standards. Deploying AWS Content may incur AWS charges for creating or using AWS chargeable resources, such as running Amazon EC2 instances or using Amazon S3 storage.
