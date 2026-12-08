# Admin Center for the Claude apps gateway: User guide

> **Sample code, not for production use as is.** The Admin Center is a sample. See the
> [Disclaimer](../../README.md#disclaimer) in its README.
>
> This is sample code, for non-production usage. You should work with your security and legal teams to meet your organizational security, regulatory and compliance requirements before deployment.

This guide explains how to set up the Admin Center and how to use it, page by page: inviting
and offboarding people, organizing them into groups, deciding which models and settings each group
gets, setting spend limits, and shipping configuration changes to the gateway.

It is written for two readers:

- **The admin**, the one person who manages people, caps and configuration.
- **Viewers**, who have read-only access to the same pages, without any one person's activity.

The operator who deploys the Admin Center uses [Setting up the Admin Center](setting-up.md).

## Contents

| Topic | What you do there |
|---|---|
| [What is the Admin Center?](what-is-the-console.md) | Learn the concepts: people, groups, policies, caps, versions, and how a change reaches people |
| [Setting up the Admin Center](setting-up.md) | Create the prerequisites, deploy the Admin Center, sign in for the first time |
| [Getting around the Admin Center](console-basics.md) | Sign in and out, navigate, search with ⌘K, pick a time range, share links |
| [Managing people](people.md) | Invite people, help them connect Claude Desktop, give Admin Center access, suspend, restore and remove |
| [Managing groups](groups.md) | Create groups, add and remove members, delete groups |
| [Managing policies](policies.md) | Decide which models, tools and client settings each group gets |
| [Making and deploying changes](changes-and-deployment.md) | Take a change from draft to running: check, save, build, deploy, roll back |
| [Managing models](models.md) | Review the model catalog, test a model, add, reprice and remove models |
| [Setting spend limits](spend-limits.md) | Set daily, weekly and monthly caps per person, group or everyone |
| [Handling spend cap requests](spend-requests.md) | Let people ask for a higher cap; approve for this month, as a standing cap, or with no cap; or deny |
| [Viewing usage and cost](usage-and-cost.md) | See tokens, estimated spend and the AWS invoice |
| [Managing Claude apps](clients.md) | Track app versions, push MDM files, configure telemetry, share the setup page |
| [Monitoring activity](activity.md) | Watch health, search logs, review sign-ins and network traffic |
| [Platform pages](platform.md) | Review security posture, the admin API and the saved configuration |
| [Turning on insights](insights.md) | Turn on the native settings that show sessions, tools and clients, and see what arrives |
| [Admin Center page reference](page-reference.md) | Every Admin Center URL, its query parameters, and the old URLs that redirect |
| [Troubleshooting](troubleshooting.md) | Messages you might see, what they mean and what to do |

## Document conventions

| Convention | Meaning | Example |
|---|---|---|
| **Bold** | A label in the Admin Center: a page, button, menu item, field or tab | Choose **Add people**. |
| `Code` | Text you type, a URL path, a file, a command or a `gateway.yaml` key | Enter `25`. Open `/spend/limits`. |
| `<placeholder>` | A value you replace with your own | `s3://<bucket>/gateway.yaml` |
| Choose | Click, tap, or press Enter on the focused control | Choose **Save**. |
| *Navigation pane* | The sidebar on the left of every Admin Center page | In the navigation pane, under **Access**, choose **People**. |

Callouts:

> [!NOTE]
> Extra information that helps but that you can skip.

> [!IMPORTANT]
> Information you need to complete the task or to avoid a surprise.

> [!WARNING]
> An action you can't undo, or one that changes access for people.

The Admin Center's own text is quoted exactly. If a label in your Admin Center differs from this guide, your
Admin Center runs a different version from the one this guide describes.

## Related documentation

- [Admin Center README](../../README.md): architecture, IAM, cost, local development and testing.
- [Gateway versions](../gateway-versions.md): which gateway versions the Admin Center supports and how to upgrade.
- [Gateway deployment guide](../../../claude-apps-gateway/docs/deployment.md): deploying the gateway itself.
- [Create the Amazon Cognito user pool](../../../claude-apps-gateway/docs/cognito.md): the identity
  provider the gateway and the Admin Center share.

---
**Next:** [What is the Admin Center?](what-is-the-console.md)
