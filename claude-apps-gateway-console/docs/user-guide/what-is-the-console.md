# What is the Admin Center?

The Admin Center is a web app for administering a Claude apps gateway. The gateway lets people
in your organization use Claude Desktop and Claude Code through Amazon Bedrock without AWS
credentials on their computers: they sign in with their work account, and the gateway sends their
requests to Bedrock. The Admin Center shows what the gateway is doing and lets one admin manage who can
use it, which models and settings they get, and how much they can spend.

**Topics**
- [What you can do with the Admin Center](#what-you-can-do-with-the-admin-center)
- [Key concepts](#key-concepts)
- [How a change reaches people](#how-a-change-reaches-people)
- [Admin Center roles](#admin-center-roles)
- [Optional capabilities](#optional-capabilities)

## What you can do with the Admin Center

| Task | Where | Guide topic |
|---|---|---|
| Invite people and help them connect Claude Desktop | **People** | [Managing people](people.md) |
| Suspend, restore or remove someone | **People**, a person's page | [Offboarding people](people.md#offboarding-people) |
| Put people into groups | **Groups** | [Managing groups](groups.md) |
| Decide which models, tools and app settings a group gets | **Policies** | [Managing policies](policies.md) |
| Add a model, change its price, test it | **Models** | [Managing models](models.md) |
| Cap spend per person, group or everyone | **Spend limits** | [Setting spend limits](spend-limits.md) |
| See who uses what, and what it costs | **Usage**, **Cost & invoice** | [Viewing usage and cost](usage-and-cost.md) |
| Ship a configuration change and roll it back | **Deployment** | [Making and deploying changes](changes-and-deployment.md) |
| Find out why a request or sign-in failed | **Logs**, **Sign-in**, **Network** | [Monitoring activity](activity.md) |

## Key concepts

| Term | Meaning |
|---|---|
| Gateway | The service that Claude apps sign in to and send model requests through. It reads its configuration, `gateway.yaml`, once when it starts. |
| Person | A user in the gateway's Amazon Cognito user pool. People sign in to Claude apps with their email address and a password they choose after the invitation. |
| Group | A Cognito group. Groups decide which policy applies to their members, and can carry a spend cap for each member. The Admin Center's own groups, `console-admins` and `console-viewers`, control Admin Center access only and never appear on the **Groups** page. |
| Policy | A block in `gateway.yaml` that says which models, tools and client settings people get. The gateway checks policies top to bottom and applies the **first one that matches** a person. The last policy is the *base policy*: it matches everyone, and every other policy inherits from it. |
| Model catalog | The models the gateway serves (`models:` in `gateway.yaml`), the Bedrock inference profile each one calls, and the rate the spend meter charges for it (`pricing.overrides`). |
| Spend cap | A daily, weekly or monthly limit in US dollars, for one person, a group or everyone. The gateway estimates spend from token counts at the meter's rates and refuses requests once a person reaches their cap. Caps live in the gateway's database, not in `gateway.yaml`. |
| Version | A saved copy of `gateway.yaml` in the Admin Center's versioned S3 bucket. The gateway bakes its configuration into its container image, so a version reaches people only after an image is built from it and deployed. |

## How a change reaches people

Changes take effect at different times, depending on where the setting lives. The Admin Center labels
each setting with one of these:

| Label | Where the setting lives | When people get the change |
|---|---|---|
| **Live** | The gateway's admin API (spend caps) | On their next request |
| **Redeploy** | `gateway.yaml`, baked into the gateway image (policies, models, telemetry) | After you save a version, build its image and deploy it. Claude Desktop re-reads its settings within about 10 minutes of the deploy. |
| **Redeploy (CDK)** | The gateway's CloudFormation stack (for example WAF rule modes) | After the operator redeploys the gateway stack |
| **MDM** | Files on each device (where Claude apps find the gateway) | After your device management tool pushes the file |

Changes to people and groups go to Cognito straight away:

| Change | When it takes effect |
|---|---|
| Invite someone | Their invitation email is sent immediately |
| Add someone to a group, or remove them | At their next gateway session |
| Suspend someone | Sign-in stops at once. With spend caps on, their next request is refused too. |
| Remove someone's Admin Center access | Within a minute |

For the full path of a configuration change, see
[Making and deploying changes](changes-and-deployment.md).

## Admin Center roles

| Role | Who | Can do |
|---|---|---|
| **Admin** | Exactly one person, set by `CONSOLE_ADMIN_EMAIL` when the Admin Center is deployed | Everything this guide describes |
| **View only** | Members of `console-viewers`. The admin grants this on a person's page. | Read every page, except a person's activity, usage and devices, which are for the admin only ([details](people.md#what-viewers-dont-see)). Can't change anything. |
| No access | Everyone else in the pool | Use Claude apps. Signing in to the Admin Center shows **No Admin Center access**. |

The Admin Center can't make anyone admin. To move the admin role to someone else, the operator changes
`CONSOLE_ADMIN_EMAIL` and redeploys the Admin Center. Anyone else found in `console-admins` is removed
from it at that deploy, and the Admin Center treats them as a viewer until then.

## Optional capabilities

What the admin can change depends on how the Admin Center was deployed:

| Capability | Setting at deploy | When it's off |
|---|---|---|
| People management: invite, Admin Center access, groups, caps, suspend, restore, remove | `CONSOLE_ONBOARDING=true` (the default) | People, groups and caps are read-only |
| Configuration editing: drafts, gateway check, save, build and deploy | `CONSOLE_MANAGED_EDITING=true` (off by default) | Policies, models and telemetry are read-only in the Admin Center. The operator edits `gateway.yaml` in the gateway repository and redeploys. |
| Tokens of each request on a person's page | `CONSOLE_INVOCATION_LOGS=true` (the default) | A person's requests are listed with duration and status, without tokens or cost |
| Spend caps | The gateway's `admin:` block and its admin keys | **Spend limits** says the admin block is disabled |

To see what's on, look at the label under your email in the navigation pane:

| Label | Meaning |
|---|---|
| **Admin** | You're the admin; configuration editing is off |
| **Managed editing** | You're the admin; drafts and saved versions are kept in the config bucket |
| **Local editing** | You're the admin on the local development server; changes write files on that computer only |
| **View only** | You have read-only access |

---
**Previous:** [User guide home](README.md) · **Next:** [Setting up the Admin Center](setting-up.md)
