# Troubleshooting

Find the message or symptom you see, then follow the fix. Messages are quoted as the Admin Center shows
them.

**Topics**
- [Signing in to the Admin Center](#signing-in-to-the-admin-center)
- [Group policies match nobody](#group-policies-match-nobody)
- [Inviting people](#inviting-people)
- [Claude Desktop gets no configuration](#claude-desktop-gets-no-configuration)
- [Spend limits](#spend-limits)
- [Models](#models)
- [Checking, building and deploying](#checking-building-and-deploying)
- [Running config doesn't match](#running-config-doesnt-match)
- [Empty or slow pages](#empty-or-slow-pages)
- [Deploying the Admin Center](#deploying-the-admin-center)

## Signing in to the Admin Center

| Symptom | Cause | Fix |
|---|---|---|
| **No Admin Center access** | Your account is in neither Admin Center group | Ask the admin to [give you view access](people.md#giving-admin-center-access). Sign out and in again. |
| Sign-in loops back to the sign-in page | The account is in neither Admin Center group | As above. For the admin, redeploy the Admin Center: the deploy puts `CONSOLE_ADMIN_EMAIL` in `console-admins`. |
| **Session timed out** | The idle or maximum session limit passed | Sign in again. You return to the page you were on. |
| **Couldn't check your access** | The Admin Center couldn't confirm your role | Choose **Try again** after a moment |
| "You're now a viewer; nothing was changed" | The admin role moved while you had the page open | Your page is read-only now. Ask the admin. |

## Group policies match nobody

**Symptom:** **Sign-in** shows a **Setup** badge, **Groups** or **Policies** says group policies can't
match anyone, and people in a group get the base policy.

**Cause:** the gateway doesn't read group membership from the Cognito token. Cognito sends groups in
the `cognito:groups` claim.

**Fix:** set `oidc.groups_claim: cognito:groups` in the gateway's `gateway.yaml` and redeploy the
gateway. The gateway's `stamp-config.sh` sets it for you when the issuer is a Cognito pool; if it's
missing, check that `OIDC_ISSUER` in the gateway's `cdk/.env` is the pool's issuer URL,
`https://cognito-idp.<region>.amazonaws.com/<pool ID>`. Verify with one user before relying on it.

## Inviting people

| Message or symptom | Fix |
|---|---|
| "The gateway only lets `<domains>` sign in." | The address's domain isn't in the gateway's `oidc.allowed_email_domains`. Change the gateway's `ALLOWED_EMAIL_DOMAINS` and redeploy it, or invite an allowed address. |
| "Already invited and hasn't signed in yet. Use Resend on their page." | [Resend the invitation](people.md#resending-an-invitation) |
| "Invite at most 25 people at a time." | Split the list |
| "Cognito's email sending limit was reached. Try again later, or set up Amazon SES for the pool." | Cognito's default sender allows about 50 emails a day. Wait, or configure Amazon SES for the pool. |
| The temporary password expired | [Resend the invitation](people.md#resending-an-invitation). It issues a new password. |
| "Inviting is off in the Admin Center." | The Admin Center was deployed with `CONSOLE_ONBOARDING=false`. Redeploy with it on. |

## Claude Desktop gets no configuration

| Symptom | Cause | Fix |
|---|---|---|
| People on a policy get a 404 from `/user/bootstrap` | The policy has no `desktop:` block | Turn on **Serve Desktop config** in the policy (or the base policy) and deploy |
| "No match: {} base." on **Policies** | No base policy matches everyone | Add a base policy, last in the order |
| **Signed in, not fetching** on **Rollout** | The device has no profile, or the app isn't pointed at this gateway | Push the [MDM file](clients.md#pushing-settings-to-devices), or send the person the [setup page](clients.md#the-setup-page) |
| A setting doesn't apply on a device | A higher-priority source on the device wins | See the precedence note in [Pushing settings to devices](clients.md#pushing-settings-to-devices) |

## Spend limits

| Message or symptom | Fix |
|---|---|
| **Live caps unavailable** | The gateway's admin API isn't reachable. **Spend limits** shows what's configured; the rows below narrow it down. |
| Admin block disabled | The gateway's `admin:` block is off. Turn it on in `gateway.yaml` with its keys, and redeploy the gateway. |
| `no_cert` | The Admin Center's Lambda can't read `<gatewayName>-admin-mtls-client`. Run the gateway's `cdk/scripts/deploy.sh`, which creates it when absent, then deploy the Admin Center with `CONSOLE_ADMIN_MTLS` on. |
| `network`, with a TLS error | Check that the gateway's port 8443 listener exists, its security group admits the Admin Center, and the client certificate is signed by the CA in its trust store |
| `denied` | The gateway refused the Admin Center's key. Check `admin.read_keys` in `gateway.yaml` and the `<gatewayName>-admin-read-key` secret. |
| "… is metered at the default tier …" | A model has no price row. Add its rates on [Models](models.md#changing-a-models-price-or-label). |
| "Couldn't refresh. Showing data from HH:MM UTC" | The last read failed. The page shows the previous data; reload later. |
| Someone's requests are refused with 429 | They reached a cap. Check **Spend limits** for the cap that applies and [raise or remove it](spend-limits.md#changing-or-removing-a-cap). |
| "Admins only. You're signed in as a viewer." on an admin's screen | The API reports no write access to the gateway's caps: check that people management is on and the write key exists |

## Models

| Bedrock column | Fix |
|---|---|
| **Profile not found** | The inference profile isn't in this account and Region. Check the ID with `aws bedrock list-inference-profiles`, and model access in Bedrock. |
| **IAM denies InvokeModel** | Allow `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the profile for the gateway's task role |
| **Needs aws_review** | The model needs the account's Bedrock data retention mode set to `aws_review` in the Region. It's account-wide; get approval first. |
| A test call fails, but the checks pass | The test uses the Admin Center's role, not the gateway's. The checks decide readiness. |

## Checking, building and deploying

| Message | Fix |
|---|---|
| "N errors. Fix them before the gateway check can run." | Choose **Go to first error →** |
| "The gateway rejected this config." | Choose **Go to the setting →**, fix it, then **Run again** |
| "Someone saved a newer version since this draft started." | Choose **Update draft**. See [Working with drafts](changes-and-deployment.md#working-with-drafts). |
| "One build runs at a time." / "One deploy runs at a time." | Wait for the running one to finish |
| "The Admin Center has no build path…" | Building needs managed editing and the Admin Center's CodeBuild project. Redeploy the Admin Center with `CONSOLE_MANAGED_EDITING=true`. |
| "Deploy rolled back" | The new tasks didn't become healthy, so the previous image keeps running. Open the version's **Build & deploy** tab, and **Tasks**, **Events →** on **Deployment**. |

## Running config doesn't match

| Card value | Meaning | Fix |
|---|---|---|
| **Drift** | The running image wasn't built from the saved `gateway.yaml` | If the uploaded file is stale, run the Admin Center's `./scripts/deploy.sh`. If the saved file is ahead, build and deploy it. |
| **Outside** badge on **Deployment** | The image was deployed outside the Admin Center | Choose **Import its config as a saved version**, when it's offered |
| **Unverified** | There's no saved file to compare, or the running image's tag doesn't end in a 12-character config hash (`<version>-<hash>`), for example an image tagged by hand | Run the Admin Center's `./scripts/deploy.sh` to upload the file. Build images with the gateway's deploy script or the Admin Center, which tag them that way. |

## Empty or slow pages

| Symptom | Fix |
|---|---|
| **Usage** empty | Claude apps aren't exporting telemetry through the gateway. Check [Telemetry](clients.md#checking-telemetry) and `telemetry.forward_to`. |
| **Cost & invoice** empty for today | Cost Explorer lags up to 24 hours |
| **Overview timed out** | Pick a shorter range, 7 days or less |
| Logs slow, "Query timed out", or "first 2,000 loaded" | Narrow the range or the filters. Logs Insights bills per GB scanned. |
| A page says "unavailable" | The Admin Center couldn't read that source. It says which, and other panels still work. |

## Deploying the Admin Center

| Message | Fix |
|---|---|
| "the Cognito pool has no Hosted UI domain" | [Create a domain](../../../claude-apps-gateway/docs/cognito.md#step-2-create-the-domain), or set `COGNITO_DOMAIN` |
| "`<bucket>` must have versioning enabled" | `aws s3api put-bucket-versioning --bucket <name> --versioning-configuration Status=Enabled` |
| "stamped gateway.yaml not found" | Deploy the gateway first, or fix `GATEWAY_CONFIG_FILE` |
| "AdminEmail `<email>` can't sign in: their account is disabled in the user pool" | The deploy stopped and rolled back, so the current admins are unchanged. Turn that person's sign-in back on (**Restore** on their page), or set `CONSOLE_ADMIN_EMAIL` to someone who can sign in, then deploy again |
| `cdk synth` fails on a retention or session value | Use a CloudWatch retention value or `never`; idle 5–1440 minutes; maximum 1–168 hours; idle no longer than the maximum |
| "the latest saved gateway.yaml was published from the Admin Center…" | Run `npm --prefix api run pull-config -- --apply`, then deploy again |
| "couldn't send the admin's invitation" | Run the command the script prints, which resends it |
| "branding failed" | The invitation went out in Cognito's default wording. Run `(cd api && node scripts/cognito-branding.mjs)` to see the plan, then with `--apply`. |

---
**Previous:** [Admin Center page reference](page-reference.md) · **Back to:** [User guide home](README.md)
