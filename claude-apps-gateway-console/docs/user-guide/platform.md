# Platform pages

The **Platform** pages describe the gateway itself. **Deployment** is covered in
[Making and deploying changes](changes-and-deployment.md#reading-the-deployment-page). This page
covers **Security**, **Admin API** and **Configuration**, which are read-only. **Insights** has its
own page: [Turning on insights](insights.md).

Admin Center URLs: `/platform/security`, `/platform/admin-api`, `/platform/config`

**Topics**
- [Reviewing security](#reviewing-security)
- [Reviewing the admin API](#reviewing-the-admin-api)
- [Reviewing the configuration](#reviewing-the-configuration)

## Reviewing security

**Security** shows the gateway's security posture as it is configured. It shows no scores or
findings.

| Card or panel | Shows |
|---|---|
| **Denied sign-ins** | Denied sign-ins and Claude Desktop bootstraps in the range, linked to **Sign-in** |
| **Sign-in MFA** | The Cognito pool's MFA setting, and the Claude app session lifetime |
| **Admin Center sessions** | The Admin Center's idle and maximum session limits |
| **Secrets** | How many secrets the gateway uses, and how many rotate automatically |
| **Data & secrets** | Where prompts go: whether the gateway keeps them, whether Bedrock invocation logging stores them, the Bedrock guardrail, telemetry signals, and the image. Then each secret's name, last change and rotation. The Admin Center shows secret metadata only, never values. |
| **Enforcement map** | Each control, where it's enforced, whether a person can bypass it, and its state |
| **Bedrock guardrail** | The guardrail the gateway enforces, if any: which models it applies to, its checks (sensitive information, restricted topics, content and word filters), and how many prompts and answers it blocked |

> [!NOTE]
> The Bedrock guardrail is a separate add-on. To change it, use `scripts/deploy.sh guardrail deploy`
> in `claude-apps-gateway-addons`.

## Reviewing the admin API

**Admin API** shows the gateway's `admin:` block as the gateway loaded it. The Admin Center uses this API
for [spend limits](spend-limits.md).

| Panel | Shows |
|---|---|
| **Configuration** | Whether it's enabled, group limit mode, fail closed, the blocked message, retention, pricing, admin groups, and the IDs of the read and write keys |
| **Read endpoints the Admin Center uses** | `GET /v1/organizations/spend_limits`, `/audit` and `/effective`, linked to **Spend limits** |
| **Availability** | Whether the Admin Center can reach it, with a summary of the caps |

The Admin Center reads with the read key. Admins with people management on change caps with the write
key. To change the `admin:` block, edit `gateway.yaml` and redeploy the gateway.

## Reviewing the configuration

**Configuration** shows the saved `gateway.yaml` and the Admin Center's own settings.

| Section | Link | Shows |
|---|---|---|
| **By section** | `#sections` | Each part of `gateway.yaml` (listen, oidc, session and store, upstreams, telemetry, access_control, and admin, enforcement, pricing and limits) with **Raw JSON**, and where the file came from |
| **gateway.yaml (redacted)** | `#yaml` | The whole file with secrets replaced, ready to copy |
| **Admin Center** | `#console` | Account, Region, gateway stack, public URL, the gateway version the Admin Center is pinned to, the task definition, the config source, and the Admin Center's mode |

The Admin Center's mode is one of **local editing**, **managed editing (drafts and publish in S3)** or
**read-only config · people management by the admin**.

For the history of versions and their diffs, see
[Deployment](changes-and-deployment.md#reading-the-deployment-page).

---
**Previous:** [Monitoring activity](activity.md) · **Next:** [Turning on insights](insights.md)
