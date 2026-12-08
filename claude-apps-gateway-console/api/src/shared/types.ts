// Shared wire types between api/ and web/. Keep this file dependency-free.

export type Enforcement = 'server' | 'bedrock' | 'device' | 'mdm' | 'off' | 'n/a';
/** How a change to a config section reaches running clients. */
export type Propagation = 'live' | 'redeploy' | 'redeploy-cdk' | 'mdm';
export type Severity = 'ok' | 'warn' | 'bad' | 'info' | 'off';

export interface Meta {
  account: string;
  region: string;
  gatewayName: string;
  gatewayPublicUrl: string;
  /** The gateway version the fleet RUNS now: the version in the running ECS image tag (falls back to buildVersion). */
  gatewayVersion: string | null;
  /**
   * The version the next Build installs (the console's GATEWAY_VERSION pin). Differs from gatewayVersion only during
   * an upgrade or rollback: drafts are then checked and linted against this version, the one they'll ship on.
   */
  buildVersion?: string | null;
  stackName: string;
  /** False when an edit mode is on: the dev server with CONSOLE_EDIT_MODE=local|managed, or a stack deployed with managed editing. */
  readOnly: boolean;
  /**
   * 'local': drafts and publish write to local files (gateway.yaml + template); nothing touches AWS.
   * 'managed': drafts live in the config bucket and publish saves a new S3 version of gateway.yaml.
   */
  editMode?: 'local' | 'managed' | 'off';
  viewerIp: string | null;
  configSource: 's3' | 'file' | 'none';
  generatedAt: string;
  /** The console's own sign-in limits (set at deploy); null on the local dev server, which has no sign-in. */
  consoleSession?: { idleMinutes: number; maxHours: number } | null;
  /** How group policies can match (routes/users.ts groupMatchMode): the sidebar's Sign-in badge reads it here. */
  groupMatch?: 'directory' | 'none' | 'unknown';
}

export interface PolicyMatch { groups?: string[]; email_domain?: string }
export interface Policy {
  index: number;
  /** Display name from the `# name:` comment above the entry (gateway.yaml has no name field). */
  name?: string;
  match: PolicyMatch;
  isCatchAll: boolean;
  cli: Record<string, unknown>;
  desktop: Record<string, unknown> | null;
  /** serve_to_desktop after inheriting the base's (gateway 2.1.309: own ?? base). Absent when neither sets it. */
  serveToDesktop?: boolean;
  /** serve_to_desktop as this policy's own entry writes it (absent when it inherits or nobody sets it). */
  serveToDesktopOwn?: boolean;
  /** True when the file writes Claude Code blocks under `code` (gateway 2.1.296+) rather than `cli`. */
  underCode?: boolean;
  /** cli/desktop with the catch-all base merged in, per gateway merge rules. */
  effective: { cli: Record<string, unknown>; desktop: Record<string, unknown> | null };
}

export interface ModelEntry {
  id: string;
  label: string | null;
  upstreamModel: Record<string, string>;
  exposedByPolicies: number[];
  /** Policies whose Claude Code default is this model: their availableModels' first entry. */
  isDefaultFor: number[];
  /**
   * Policies whose Claude Desktop default is this model. Desktop's list follows the models: catalog order filtered by
   * the policy (verified on gateway 2.1.274 and 2.1.309), so its first model can differ from Claude Code's.
   */
  isDesktopDefaultFor?: number[];
  profileScope: 'global' | 'us' | 'eu' | 'apac' | 'other';
}

export interface NormalizedConfig {
  sha256: string | null;
  source: 's3' | 'file' | 'none';
  listen: { public_url?: string; port?: number; trusted_proxies?: string[] };
  oidc: Record<string, unknown>;
  session: { ttl_hours?: number; jwt_secret_entries: number };
  store: { host?: string; database?: string; max_connections?: number; sslmode?: string };
  upstreams: Array<Record<string, unknown>>;
  models: ModelEntry[];
  autoIncludeBuiltinModels: boolean;
  policies: Policy[];
  telemetry: { forward_to: Array<{ url: string; metrics: boolean; logs: boolean; traces: boolean }>; resource_attributes?: Record<string, string> };
  accessControl: { allow_cidrs: string[]; deny_cidrs: string[] };
  limits: Record<string, unknown>;
  timeouts: Record<string, unknown>;
  rateLimits: Record<string, unknown>;
  admin: { enabled: boolean; writeKeyIds: string[]; readKeyIds: string[]; adminGroups: string[]; blockedMessage?: string; groupLimitMode?: string; retention: Record<string, number | undefined> } ;
  enforcement: { fail_closed_on_error: boolean };
  pricing: Record<string, unknown> | null;
  loadTestMode: boolean;
  rawRedactedYaml: string;
}

export interface ConfigIntegrity {
  savedSha256: string | null;
  tasks: Array<{ taskId: string; sha256: string; loadedAt: string }>;
  status: 'match' | 'drift' | 'unknown';
  runningImage: string | null;
  runningTagHash: string | null;
  method: 'image-tag' | 'none';
  note: string;
}

/** What the console records on each gateway.yaml version it saves (S3 user metadata, x-amz-meta-console-*). */
export interface PublishMeta {
  publishedBy: string; author: string; title: string; draftId: string; kind: string; changes: number;
  baseSha: string; baseVersionId: string | null; at: string;
  /** 'import': the running config, imported as a saved version. Absent: published from a draft. */
  via?: 'import';
}

/** The saved config (latest S3 version) against what runs: GET /config/state. */
export interface SavedState {
  status: 'ahead' | 'match' | 'outside' | 'unknown';
  /** Saved versions newer than the running one (status 'ahead'). */
  ahead: number;
  latest: { versionId: string; hash12: string; uploadedAt: string; saved: PublishMeta | null } | null;
  running: { tag: string | null; hash12: string | null; versionId: string | null };
  /** Import the running config as a saved version (status 'outside', managed editing, matching local file). */
  import: { available: boolean; reason?: string; file?: string };
}

export interface AccessListRow {
  dimension: string;
  allow: string[];
  deny: string[];
  ask: string[];
  lock: { key: string; on: boolean } | null;
  enforcement: Enforcement;
  appliesTo: string;
  note?: string;
  definedIn: string[];
  propagation?: Propagation;
}

export interface AuditEvent {
  ts: string;
  evt: string;
  request_id?: string;
  sub?: string;
  email?: string;
  path?: string;
  model?: string | null;
  upstream?: string | null;
  status?: number;
  ms?: number;
  client_ip?: string;
  reason?: string;
  result?: string;
  sha256?: string;
  policy_index?: number;
  [k: string]: unknown;
}

export interface Series { t: string; [k: string]: number | string }

