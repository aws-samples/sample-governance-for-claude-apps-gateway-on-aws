# Gateway versions: what the Admin Center supports

The Admin Center reads and writes the gateway's own `gateway.yaml` and predicts what each Claude client
receives. Both depend on the gateway version, so this page records the version we run, what the
Admin Center supports on it, what it does not, and how a version's behaviour was established.

**Written** 2026-10-30, after the upgrade from gateway 2.1.274 to 2.1.309 was checked on a test
deployment.

## 1. Versions in play

| | Version | Where it comes from |
|---|---|---|
| Running gateway | `2.1.319`, image tag `2.1.319-20d41691303f` | the ECS service's task definition; deployed from the Admin Center 2026-11-30 20:29–20:33 UTC (§10) |
| What the next Build installs | `2.1.319` | `GATEWAY_VERSION` in the Admin Center's `.env` → the `gatewayVersion` CDK context → the API Lambda's environment |
| Previous | `2.1.309`, image tag `2.1.309-r2-61834fd66f86` | still in ECR, so a rollback is one Deploy (2.1.309 starts on the database 2.1.319 migrated) |
| Newer, not taken | `2.1.312` existed on 2026-10-29, and the release channel marked `2.1.308` stable | the release index. We shipped the version we had tested end to end. |

Upgrading means changing `GATEWAY_VERSION`, deploying the Admin Center, then publishing, building and
deploying from the Admin Center. Nothing is installed by editing that variable alone.

## 2. The two versions the Admin Center tracks

`gatewayVersions()` (`api/src/core/gatewayCheck.ts`) returns both:

- **running** — parsed from the running image tag (`<version>-<sha12>`). Describes what people get
  right now, so the policy pages' "what clients receive" previews use it.
- **build** — the `GATEWAY_VERSION` pin, which the next Build installs. A draft will ship on it, so
  draft checks, version gates and the draft review's previews use it.

Outside an upgrade they're equal. During one they differ, and the Admin Center says so: the Deployment page
shows the running version, and the draft review labels each prediction with the version it applies to.
If the ECS lookup fails, the pin is used for both. If neither is known, the Admin Center falls back to the
behaviour of the older gateway rather than guessing.

## 3. Settings that need a minimum version

The gateway refuses to boot on a key it doesn't know, so the Admin Center blocks publishing one that the
version it will ship on would reject. The source of truth is `MIN_GATEWAY` in
`api/src/shared/policyEdit.ts`; the editor locks the same control at the same version.

| Setting | Needs | In the editor |
|---|---|---|
| `desktop.disableBypassPermissionsMode` ("Bypass mode (Desktop)") | 2.1.281 | editable |
| `desktop.blockReadsOutsideWorkingDirectories` ("Block reads outside working folders") | 2.1.281 | editable |
| `desktop.sshClientPath` ("SSH client program") | 2.1.281 | editable |
| `desktop.configRecheckIntervalMinutes` ("Config re-check interval") | 2.1.281 | editable |
| `cli.deniedModels` | 2.1.299 | no control; file-level only (§6) |
| `cli.availableModelsMatch` | 2.1.299 | no control; file-level only (§6) |
| `extra.serve_to_desktop` ("Claude Code settings in Desktop sessions") | 2.1.309 | editable |

All seven are available on 2.1.309. Below the minimum the editor locks the control and the API
refuses to publish with the key set.

`serve_to_desktop`'s minimum is recorded as 2.1.309 because that is where we verified it: booted on
the live config, 2.1.274 rejected the key and 2.1.309 accepted it. The first version that accepts it
may be lower. The gate is deliberately conservative, and it costs nothing while we run 2.1.309.

## 4. Behaviour the Admin Center predicts per version

| Behaviour | From | How established |
|---|---|---|
| `/managed/settings` answers Claude Desktop sessions `404` unless the policy sets or inherits `serve_to_desktop: true`, or the file uses `code:` | 2.1.309 | both binaries booted on the live config and called with each client's user agent; confirmed live through the rollout |
| Desktop bootstrap marks 1M-context models (`supports1m`) | 2.1.284 | the same local boots; confirmed live (Opus 5.5, Opus 5, Fable 5 marked, Haiku 4.5 not) |
| `cli.deniedModels` removes a model from what a policy offers | 2.1.299 | the gateway's config reference, applied in the Admin Center's previews |
| `device.deny` audit event, with `requested_from` | 2.1.290 | the event's shape read from the binary; confirmed live by pressing Deny |
| `inference` audit events carry `upstream_request_id` | 2.1.295 | read from the binary; confirmed live on a real model call |
| `/effective` resolves a person's groups from their latest sign-in, so a group cap stops applying once they leave the group | 2.1.295 | the gateway's release note; confirmed live, which is why the Admin Center's own correction for it was removed |
| Claude Code blocks may be written under `code:` instead of `cli:` | 2.1.296 | the gateway's config reference; the Admin Center reads either spelling |
| An unknown Desktop key is a boot **warning**, not a refusal, and is sent to Claude Desktop as written | 2.1.309 | the Admin Center's own gateway check against 2.1.309 (2.1.274 rejected the same file) |
| `count_tokens` is answered for models that support it (of this catalog, Haiku 4.5) and `501` for the rest | 2.1.309 | live, per catalog model. 2.1.274 answered every one `501`. |

## 5. Supported on 2.1.309

| Capability | State |
|---|---|
| 68 policy settings as forms, with per-setting delivery channel, enforcement (SERVER / DEVICE / MDM) and merge rule | supported |
| `serve_to_desktop`, including inheritance from the base and a group's opt-out | supported |
| Draft → lint → gateway check → publish → build → deploy, and rollback by deploying an older version | supported |
| Gateway check across versions during an upgrade: the target binary is verified and mounted into the running image | supported, from the deployed Admin Center only (§6) |
| The gateway's boot warnings on a check result, named by policy and setting | supported |
| Predicting each client payload (`/user/bootstrap`, `/managed/settings`) using the gateway's own merge, OTLP identity and Claude Desktop OAuth rules | supported; equal to the live answers for both of our policies |
| Audit events: all 18 the Admin Center knows, including `device.deny`, with `upstream_request_id` on model calls | supported |
| Network page: every gateway route labelled, including `/api/oauth/usage` and `/api/hello` | supported |
| Spend limits, caps and their audit trail through the gateway's admin API | supported |
| Bedrock guardrail panel, including which of the gateway's catalog models the enforced guardrail covers | supported |

## 6. Not supported, and why

| Thing | State | Why |
|---|---|---|
| **Claude Desktop's Code tab** | not reachable with our config | Desktop applies managed Claude Code settings in the Code tab only when the bootstrap marks them gateway-managed, which the gateway does only for a `code:` file. `serve_to_desktop: true` does not change it: the gateway warns about this at every boot, and our live bootstrap carries no such mark. Cowork does get the settings. Not yet confirmed from a Desktop client; it's test 15 in the upgrade's manual list. |
| **Writing `code:`** | read-only | The Admin Center reads either spelling and keeps the one the file already uses, because the gateway refuses `code:` beside `cli:`. It cannot convert a file. Converting also changes how Desktop runs Cowork and Chat, which needs its own decision. |
| **`cli.deniedModels`, `cli.availableModelsMatch`** | no editor control | Valid in the file, linted, and `deniedModels` is applied in previews. There is no form control, so they can only be set outside the Admin Center. |
| **Model matching beyond exact ids** | approximate | The gateway also matches family aliases, dated and provider spellings, prefixes and wildcards. The Admin Center matches exact ids and marks a preview "approximate" instead of reimplementing the matcher. |
| **MDM-only keys** (`allowedProviders`, `forceLogin*`) | out of scope | Device-resident; the gateway cannot deliver them. The Policies page says so rather than offering them. |
| **Upstreams** (including `assume_role` for per-developer AWS attribution) | not editable | The Admin Center summarizes each upstream's credential kind and never edits the `upstreams:` block. |
| **Settings with no control** | shown, not explained | Listed under "Also set, not explained here yet" on the policy page, and preserved when you edit. |
| **Desktop's default model** | one star shown | Desktop's default is the first catalog model the policy allows; Claude Code's is the first `availableModels` entry. They differ when the two orders differ. The data is computed (`isDesktopDefaultFor`); the Models page still shows a single default star. |
| **Cross-version check on a laptop** | deployed Admin Center only | The local dev server can only check with the running image, so during an upgrade it reports that and points at the deployed Admin Center's build project (or `build/build.sh` with `MODE=check`). |

## 7. Upgrading to a newer gateway

The order matters, and each step is reversible on its own.

1. **Read the release notes** for every version between the running one and the target. Look for new
   routes, new or renamed settings, changed delivery and new audit fields.
2. **Allow new routes in the WAF first** (gateway stack). An older gateway answers an unknown route
   `401`/`404`, so allowing a route before the image exists is safe; the reverse locks clients out.
3. **Set `GATEWAY_VERSION`** and deploy the Admin Center. Drafts are then linted and checked against the
   target version while the old gateway still runs.
4. **Publish** any setting the new version needs, **Build**, then **Deploy** from the Deployment page.
5. **Verify** against the live gateway, not only the Admin Center's own view.

For an upgrade that changes delivery, as 2.1.309 did, publish the setting that preserves today's
behaviour *before* deploying the image. We published `serve_to_desktop: true` first, so Cowork never
lost its settings.

## 8. Rollback

Deploy the previous saved version from the Deployment page; ours took about 5 minutes. Two things to
know:

- A saved version that uses a newer key cannot run on the older gateway. Our V1 carries
  `serve_to_desktop`, which 2.1.274 rejects at boot, so a rollback must deploy the version saved
  *before* that key was added (V0, `2.1.274-3c63bbc1a24d`), not just the older image.
- On 2.1.274, Spend limits would again show a group's cap for someone who left their last group. The
  Admin Center's correction for that was removed once the gateway fixed it. Display only; the gateway
  enforces caps from the sign-in token either way.

## 9. How a version's behaviour is established

Claims in this file come from one of these, in order of preference. Anything we could not establish
is named as such rather than assumed.

1. **The gateway's own binary and config reference.** Both binaries are downloaded, their checksum
   checked against the signed release manifest, and the relevant code read
   (`packaging/verify/out/upg/bin_grep.py`, `bin_rules.py`). This is how the merge rules, the
   bootstrap's identity attributes and Claude Desktop's OAuth normalization were settled.
2. **Booting both versions locally** on the live `gateway.yaml`, then calling each endpoint with each
   Claude client's user agent and comparing the answers.
3. **The live gateway**, during and after the rollout, with real sessions
   (`packaging/verify/step4_deploy.py`).
4. **A test that encodes the rule**, naming the observation it came from
   (`api/test/contract/gateway-309.test.ts`, `gateway-preview-rules.test.ts`).

## 10. Upgrade to 2.1.319 (deployed 2026-11-30)

So the gateway enforces group budgets itself (pooled budgets) for the spend cap requests
feature. Deployed 2026-11-30 from the Admin Center: Build 20:27–20:29, Deploy 20:29–20:33 UTC, no failed probe in the
rollout; the record and the live tests are in `packaging/verify/UPGRADE-2.1.319.md`. Not yet deployed: the gateway
stack's WAF route for the cost report (step 1 below), which needs the gateway's `cdk/.env`; nothing calls it yet.

**What was changed**

| Where | Change |
|---|---|
| Gateway `cdk/scripts/setup.sh`, `cdk/bin/app.ts` | `CLAUDE_VERSION` / `claudeVersion` 2.1.309 → 2.1.319 |
| Gateway WAF route allowlist | adds `GET /v1/organizations/analytics/cost` (the cost report) |
| Gateway `stamp-config.sh` | `admin.blocked_message` is now only the next step (`ask for a higher cap at <console>/my/spend`), because 2.1.319 writes `spend limit reached · resets Dec 1 · ` before it |
| Admin Center `.env.example` | `GATEWAY_VERSION=2.1.319` (your own `.env` too, before deploying the Admin Center) |
| Admin Center `api/src/core/builtinModels.ts` | regenerated from the 2.1.319 binary: the same 22 models, only the version line changes |

**What 2.1.310 to 2.1.319 bring that matters here** (from the changelog)

- 2.1.316: pooled group budgets (`pooled_budget` on a group's monthly cap). 2.1.319: `admin.pooled_conflict_rule` and
  `admin.pooled_priority_order` for people in several budgeted groups.
- 2.1.317: the cost report, `GET /v1/organizations/analytics/cost`, and a daily record of each developer's groups.
- 2.1.319: the 429 reads `spend limit reached · resets Dec 1` then `admin.blocked_message`; `/usage` shows spend to
  developers with no cap; optional `login_notice`; `CLAUDE_GATEWAY_LOG_FORMAT=json`.
- 2.1.316: a request naming a model a policy doesn't allow now gets a 400 naming the field (a fix).
- 2.1.314: optional `groups` on upstreams; 2.1.312: `oidc.user_id_claim`. Neither is used here.

Not taken: 2.1.321's `policy_mode: layered` change (this config doesn't use `layered`) and its Bedrock upstreams
ignoring `ANTHROPIC_*_BASE_URL` (none is set). The release channel marked 2.1.326 stable on 2026-11-30; moving to it
needs the same checks.

**How it was established** (method 2 in §9, plus the binary)

- Both binaries downloaded and their SHA-256 matched to the release manifests.
- Both booted locally on this deployment's stamped template (distroless `cc-debian13` as in production, a
  TLS Postgres): each starts with the same single warning (the `code:` block note). 2.1.319 adds gateway migrations
  7 and 8.
- Rollback: 2.1.309 starts on a database 2.1.319 migrated. A pooled budget made on 2.1.319 stays stored, isn't
  enforced or shown on 2.1.309, and applies again back on 2.1.319.
- Admin API on 2.1.319: pooled budgets are accepted only on a group's monthly cap with a member amount; they read back
  with `paused` and `period_to_date_spend`; `pooled_budget: {amount: null}` removes one; a cap write without the
  field keeps it. The cost report answers 200 with the write key (2.1.309: 401).
- Routes: the strings of 2.1.319 add eight route-like paths over 2.1.309. Only the cost report is a gateway route;
  the other seven answer 401 on both versions, as any unknown `/v1/*` path does.

**Steps to deploy** (the order in §7)

1. Deploy the gateway stack with the new WAF route (safe before the image: 2.1.309 answers it 401).
2. Set `GATEWAY_VERSION=2.1.319` in the Admin Center's `.env` and deploy the Admin Center.
3. Build and deploy the gateway from the Deployment page (or `setup.sh`/`deploy.sh` with the new pin), with
   `CONSOLE_URL` set so the 429 links to My spend.
4. Verify live: a sign-in, a request on each model, `/effective`, a group cap write, and the 429 text.
