// Runtime settings. Lambda gets these from the stack; local dev from ../.env or the shell.

export interface Settings {
  region: string;
  profile?: string;
  gatewayStackName: string;
  gatewayName: string;
  gatewayPublicUrl: string;
  /**
   * Origin the admin API (/v1/organizations/*) is called on. The gateway serves it on a mutual-TLS listener
   * (<publicUrl>:8443) and answers 403 on 443. Unset: gatewayPublicUrl (gateways deployed before 2026-10-14).
   */
  gatewayAdminUrl?: string;
  /**
   * Secrets Manager secret with the console's client certificate for that listener, JSON {cert, key, ca?} (PEM;
   * `ca` only for a non-public server certificate, e.g. a local gateway). Set: admin calls go over Node's TLS stack with
   * the certificate. Unset: plain fetch, which the gateway refuses once the admin API is mutual-TLS only.
   */
  gatewayAdminMtlsSecret?: string;
  logGroup: string;
  /** The WAF's request log (who reached the load balancer, from where, with which tool). */
  wafLogGroup: string;
  /**
   * Bedrock model invocation logs, metadata only (CONSOLE_INVOCATION_LOGS): the tokens of each
   * gateway request, found by the gateway line's upstream_request_id. Unset: requests are listed without tokens.
   */
  invocationLogGroup?: string;
  /**
   * Claude Code and Desktop events the gateway relays to its collector when
   * telemetry.forward_to sets logs: true (the gateway stack's ClientEventsLogGroupName output). Missing group: the
   * gateway stack predates the pipeline, and Platform › Insights says so.
   */
  clientEventsLogGroup: string;
  cognitoUserPoolId: string;
  cognitoAdminGroup: string;
  /** Members may open the console read-only. Granted and removed from the console by the admin. */
  cognitoViewerGroup: string;
  /**
   * The one console admin, set when the stack is deployed (CONSOLE_ADMIN_EMAIL). Being in the admin group isn't
   * enough on its own: anyone else found there gets view-only access (and the next deploy removes them).
   * Unset (local dev, tests): any admin-group member is admin.
   */
  consoleAdminEmail?: string;
  /** s3://bucket/key of the stamped gateway.yaml (deployed stack). */
  configS3Uri?: string;
  configFile?: string;
  gatewayVersion?: string;
  /** Local edit mode only: where drafts and publish backups live (dev server default <console>/.local). */
  localDir?: string;
  /** Local edit mode only: the committed gateway.yaml.template that deploys stamp from. */
  templateFile?: string;
  /** Console sign-in limits (set by the stack from .env CONSOLE_SESSION_*); unset on the local dev server. */
  consoleSession?: { idleMinutes: number; maxHours: number };
  /**
   * Where the directory snapshot (core/directory.ts) is kept. `directoryS3Uri` (DIRECTORY_S3_URI, the stack's own
   * unversioned bucket): shared by every API instance. Otherwise this process's memory, or with
   * DIRECTORY_STORE=local the local edit dir. Never the config bucket: it's versioned and rewritten every few minutes.
   */
  directoryS3Uri?: string;
  directoryStore?: 'local' | 'memory';
  /**
   * The stack's directory refresher (DIRECTORY_REFRESH_FN, api/src/directory-refresh.ts): a Lambda with 5 minutes
   * instead of the API's 29 s. Set: the API asks it to rebuild an old or missing copy instead of building itself.
   */
  directoryRefreshFn?: string;
}

function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (!v) throw new Error(`Missing required setting ${name}`);
  return v;
}

export function loadSettings(): Settings {
  const gatewayName = req('GATEWAY_NAME', 'claude-gateway');
  return {
    region: req('AWS_REGION', 'us-east-1'),
    profile: process.env.AWS_PROFILE || undefined,
    gatewayStackName: req('GATEWAY_STACK_NAME', 'ClaudeGatewayStack'),
    gatewayName,
    gatewayPublicUrl: req('GATEWAY_PUBLIC_URL'),
    gatewayAdminUrl: process.env.GATEWAY_ADMIN_URL?.replace(/\/$/, '') || undefined,
    gatewayAdminMtlsSecret: process.env.GATEWAY_ADMIN_MTLS_SECRET || undefined,
    logGroup: process.env.GATEWAY_LOG_GROUP ?? `/${gatewayName}/gateway`,
    wafLogGroup: process.env.WAF_LOG_GROUP ?? `aws-waf-logs-${gatewayName}`,
    invocationLogGroup: process.env.BEDROCK_INVOCATION_LOG_GROUP || undefined,
    clientEventsLogGroup: process.env.CLIENT_EVENTS_LOG_GROUP || `/${gatewayName}/client-events`,
    cognitoUserPoolId: req('COGNITO_USER_POOL_ID'),
    cognitoAdminGroup: req('COGNITO_ADMIN_GROUP', 'console-admins'),
    cognitoViewerGroup: req('COGNITO_VIEWER_GROUP', 'console-viewers'),
    consoleAdminEmail: process.env.CONSOLE_ADMIN_EMAIL?.trim().toLowerCase() || undefined,
    configS3Uri: process.env.CONFIG_S3_URI || undefined,
    configFile: process.env.GATEWAY_CONFIG_FILE || undefined,
    gatewayVersion: process.env.GATEWAY_VERSION || undefined,
    localDir: process.env.CONSOLE_LOCAL_DIR || undefined,
    templateFile: process.env.GATEWAY_TEMPLATE_FILE || undefined,
    directoryS3Uri: process.env.DIRECTORY_S3_URI || undefined,
    directoryStore: (['local', 'memory'] as const).find((x) => x === process.env.DIRECTORY_STORE),
    directoryRefreshFn: process.env.DIRECTORY_REFRESH_FN || undefined,
    consoleSession: process.env.CONSOLE_SESSION_IDLE_MINUTES && process.env.CONSOLE_SESSION_MAX_HOURS
      ? { idleMinutes: Number(process.env.CONSOLE_SESSION_IDLE_MINUTES), maxHours: Number(process.env.CONSOLE_SESSION_MAX_HOURS) } : undefined,
  };
}
