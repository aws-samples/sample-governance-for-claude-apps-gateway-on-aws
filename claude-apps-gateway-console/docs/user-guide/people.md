# Managing people

**People** lists everyone in the gateway's Cognito user pool, with their activity, usage and spend.
From here the admin invites people, gives Admin Center access, and suspends or removes people who leave.

Admin Center URL: `/access/people` · a person: `/access/people/<sub>`

**Topics**
- [Before you begin](#before-you-begin)
- [Finding people](#finding-people)
- [Inviting people](#inviting-people)
- [Helping people connect Claude Desktop](#helping-people-connect-claude-desktop)
- [Resending an invitation](#resending-an-invitation)
- [Viewing a person](#viewing-a-person)
- [Giving Admin Center access](#giving-admin-center-access)
- [Offboarding people](#offboarding-people)
- [Acting on several people at once](#acting-on-several-people-at-once)
- [Exporting the list](#exporting-the-list)

## Before you begin

- Changing people needs the **admin** role and people management on (`CONSOLE_ONBOARDING=true`,
  the default). Viewers see the same pages without the buttons.
- A person's activity is for the admin only. Viewers see each person's status, spend caps and policy,
  and the totals on **People**, but not their requests, usage or devices. See
  [What viewers don't see](#what-viewers-dont-see).
- Every change is written to the Admin Center's audit log with who made it, who it affected and the
  reason given.
- Nobody can act on the admin or on themselves. The admin role moves only by redeploying
  the Admin Center with a different `CONSOLE_ADMIN_EMAIL`.

## Finding people

**Filters.** The pills above the table narrow the list. Each shows a count.

| Filter | Who it shows |
|---|---|
| **All** | Everyone in the pool |
| **Active** | People who made a model request in the time range |
| **Near or over cap** | People at 75% or more of the monthly cap that applies to them |
| **Never signed in** | No sign-in on record: not on the gateway's spend meter, no session in 30 days, no activity in the range |
| **Outdated client** | People whose Claude app, from telemetry, is older than the newest version seen across your users |
| **Admin Center access** | People who can open the Admin Center |
| **Suspended** | Sign-in off and Claude requests blocked. **Restore access** undoes it. |
| **Former** | People removed or whose invitation was revoked, from the offboarding records |

**Group.** Choose **All groups** or **Group: `<name>`** to see one group's members.

**Rank by.** Sorts the list. The options are **Spend this month (meter) ↓** (the default),
**Est. spend in range (telemetry) ↓**, **Tokens in range ↓**, **Requests in range ↓**,
**Closest to their cap ↓**, **Last seen (newest first)** and **Email A–Z**.

**Search.** Type part of a name, an email address, a user ID (`sub`) or a group. The jump search (⌘K) finds people
the same way.

The default columns are **Person**, **Status**, **Policy**, **Spend MTD**, **Requests** and
**Last seen**, plus **Groups** when policy groups exist. When everyone gets the same policy, the column shows only
groups, and the policy is named once above the table. Under **Columns** you can add **Client**,
**Uses**, **Error rate**, **Tokens**, **Telemetry USD**, **Today**, **Sessions**, **Cap used**,
**Sign-ins** and **Desktop fetches**. The dot next to **Requests** shows the error rate: green below
1%, amber below 5%, red at 5% or more.

Under the table, **More: groups and orphans** lists the Cognito groups and the policy each selects,
and *orphans*: deleted users who still appear in the gateway's recent audit log.

## Inviting people

An invitation creates the person in Cognito and emails them a temporary password and a link to the
Claude Desktop setup page.

**To invite people**

1. On **People**, choose **Add people**.
2. For **Email addresses**, enter up to 25 addresses, one per line or separated by commas. The field
   shows which email domains the gateway lets sign in; addresses from other domains can't be invited.
3. (Optional) Under **Groups**, select the groups that decide which [policy](policies.md) applies to
   these people. With no group, they get the base policy.
4. Under **Admin Center access**, keep **No access** (Claude Desktop only), or choose **View only**
   (can open the Admin Center, read-only).
5. (Optional) For **Monthly spend cap**, keep the default for new people, enter another amount such
   as `10` or `12.50`, or leave it empty for no cap. This field appears only when spend caps are on.
6. Choose **Check N addresses**. Nothing is sent. Each row shows its outcome and the policy the
   person will get:

   | Outcome | Meaning |
   |---|---|
   | **will be invited** | Ready |
   | **already in the pool** | Already a user. If they haven't signed in yet, use **Resend invite** instead. |
   | **can't invite** | For example, the email domain isn't allowed |

   A row also says whether that policy gives Claude Desktop its configuration.
7. Choose **Send N invitations**.
8. Copy the connection steps the sheet shows and send them to the people you invited, then choose
   **Done**, or **Invite more**.

> [!NOTE]
> Changing any field after **Check** clears the check: run it again before you send.

> [!IMPORTANT]
> With Cognito's default email sender, the pool can send about 50 emails a day. The sheet says so
> when that's the case. For more, set up Amazon SES for the pool.

The temporary password is valid for the number of days the pool allows (7 for a pool created with
[the gateway's Cognito guide](../../../claude-apps-gateway/docs/cognito.md)). The email and the
sheet both state it.

## Helping people connect Claude Desktop

**To get the connection steps**

1. On **People**, choose **How people connect**.
2. Share the setup page link, `<console URL>/connect`. It's public, needs no sign-in, and walks a
   person through installing the configuration on macOS or Windows. See
   [The setup page](clients.md#the-setup-page).

The sheet also offers the files your device management tool can push instead: **.mobileconfig**
(macOS), **.reg** (Windows) and **managed-settings.json** (Linux, saved as
`/etc/claude-desktop/managed-settings.json`, owned by root). For pushing files to every computer,
see [Pushing settings to devices](clients.md#pushing-settings-to-devices).

> [!NOTE]
> If the base policy doesn't serve Claude Desktop configuration, the sheet warns you. Turn on
> **Serve Desktop config** in the base policy, or people who match it get no configuration.

> [!NOTE]
> Claude Code isn't covered by the setup page. It signs in to a gateway only on a private network
> address.

## Resending an invitation

Resend when someone hasn't signed in and their temporary password expired or the email was lost. A
resend replaces the temporary password.

**To resend an invitation**

- On the person's page, next to **invited · hasn't signed in**, choose **Resend invitation**.
- Or select one or more people on **People**, then choose **Actions**, **Resend invite**.

## Viewing a person

Choose a person to open their page. The header shows their status, Admin Center role, the policy that
applies to them (**#N `<title>`**, or **no policy matched · gateway defaults**) and their groups.

| Section | Shows |
|---|---|
| **Overview** | Requests, errors, sign-ins, Desktop fetches (admin only); user ID, Cognito status, groups, Admin Center access, resolved policy, created, last seen |
| **Activity** (admin only) | Their requests, newest first, 50 a page, with tokens and an estimated cost ([Requests and tokens](#requests-and-tokens)); denied or failed requests (newest 50); recent events (newest 200). **All events in Logs →** opens [Logs](activity.md#searching-logs) for this person. |
| **Sessions & tools** (admin only) | Their Claude Code sessions, 25 a page (start, length, client, prompts, requests, tools, errors, tokens, cost), the tools they used and the errors their client reported. Needs **Request events** ([Turning on insights](insights.md)) |
| **Performance** (admin only) | Requests, errors, error rate and p50 and p95 duration by model; speed by client (time to first token) with **Request events** on |
| **Usage & spend** (admin only) | Tokens and spend by model, cost over time, and their caps for each period. Admins can **Set a cap** or **Change** it. |
| **Devices & clients** (admin only) | The Claude apps and versions they use |
| **Policy** | What the resolved policy gives them |

Each section has its own link: add `#overview`, `#activity`, `#sessions`, `#performance`, `#usage`,
`#devices` or `#policy` to the URL.

### Requests and tokens

<!-- -->
**Activity** lists every model request the person sent through the gateway, from any client: Claude Code,
Claude Desktop, Cowork, the Agent SDK or any other API client. Each row shows the time (UTC), model, status,
duration, tokens (input / output, cache read / cache write), output tokens a second and an estimated cost.
Choose the time to open the request's line in Logs. **Older** and **Newer** move between pages of 50.
With **Request events** and **Client name and version** on ([Turning on insights](insights.md)), each
request also shows the app and version that sent it, and the time to its first token.

Tokens come from Bedrock's model invocation log. Setting up the Admin Center turns that logging on unless
it is deployed with `CONSOLE_INVOCATION_LOGS=false` ([Setting up](setting-up.md)). The gateway's audit line
for each request carries Bedrock's request ID, and the invocation record with that ID has the token counts.
The records hold no prompt or response text: every data delivery is turned off.

| Tokens column shows | Meaning |
|---|---|
| Numbers | From the Bedrock record |
| **arriving** | Bedrock delivers a record about 5 minutes after the call |
| **no record** | The request was refused before it reached Bedrock, went to another upstream, or invocation logging was off at the time |
| **—** | The Admin Center doesn't read invocation logs, or the account's logging goes elsewhere or is off; a note above the list says why |

The cost is an estimate at list price: the `pricing.overrides` row in `gateway.yaml` when there is one
(what the gateway's spend meter uses), otherwise the AWS Price List for the model in the upstream's
Region. Without an override, cache writes are priced at the 5-minute rate, 1.25 × the input rate
([Anthropic prompt caching pricing](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#pricing)),
because the record doesn't say which cache duration was used. Cache reads aren't the same multiple of the
input rate for every model, so a request that read the cache shows no cost when neither source gives a
cache read rate. Spend caps always use the gateway's meter.

> [!NOTE]
> Bedrock model invocation logging is one setting per AWS account and Region, and records every Bedrock
> call made there, not only the gateway's. The Admin Center shows only the records whose request IDs
> appear on the person's gateway lines. Calls the gateway sends to Bedrock in another Region have no
> tokens here.

<!-- -->
If the account and Region already had an invocation logging configuration when the Admin Center was
deployed (a central logging setup, for example), the Admin Center keeps it exactly as it is and doesn't
read it. The deploy prints `Bedrock invocation logging: this account and Region already had a
configuration, left as it is`, and the note above a person's requests names where that logging goes.
To have tokens here, turn that configuration off and deploy the Admin Center again: every deploy checks
the setting again. If someone turns the Admin Center's logging off later, the note says so, and the next
deploy turns it back on.

Each record is about 0.7 KB of metadata (712 bytes per request, measured on 2026-12-01), ingested into
CloudWatch Logs and kept 3 months. A million model requests in the account and Region is about 0.7 GB
ingested, about $0.35 at the us-east-1 ingestion rate of $0.50 per GB
([Amazon CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/)).

### What viewers don't see

<!-- -->
A person's activity is for the admin only. The Admin Center's API enforces this, so a viewer can't
read it by calling the API directly either. For a viewer:

- A person's page has **Overview**, **Spend caps** and **Policy**. Overview has no request counts and
  says **Activity, usage and devices are visible to the admin only.** **Spend caps** shows the same
  caps and spend as [Spend limits](spend-limits.md).
- [Logs](activity.md#searching-logs) shows everyone's events without who sent them, and doesn't
  search by person.
- **Overview**'s recent events don't show who sent them.
- One person's usage, opened from **Usage**, isn't available.

Viewers still see the totals on **People**, the ranking on **Usage**, and **Spend limits**.

For someone who was offboarded, a callout shows who suspended or removed them and when, their spend
at that time, any step that didn't finish, and the history of offboarding actions.

## Giving Admin Center access

The admin decides who can view the Admin Center. Viewers can read every page and change nothing,
except that a person's activity is for the admin only (see
[What viewers don't see](#what-viewers-dont-see)).

**To give or remove view-only access**

1. Open the person's page.
2. In **Overview**, for **Admin Center access**, choose **View only** or **No access**.

The change applies straight away; a person whose access is removed can no longer open the Admin Center
within a minute. You can also select people on **People** and choose **Actions**,
**Give view-only access** or **Remove Admin Center access…**.

## Offboarding people

Offboarding happens in two stages: **Suspend** (reversible) and then **Remove permanently**. A
person who never accepted their invitation is offboarded with **Revoke invite**.

| Action | What changes | What's kept |
|---|---|---|
| **Suspend** | Sign-in is turned off and they're signed out everywhere. With spend caps on, their own monthly cap is set to $0, so their next Claude request is refused; their previous cap is saved. View-only Admin Center access is removed. | Their groups and policy, so restoring is one step. Their spend history, logs and usage. The Claude Desktop configuration on their device, which stops working once sign-in fails. |
| **Restore access** | Sign-in is turned back on. Their monthly cap goes back to what it was. View-only Admin Center access comes back if they had it. | The offboarding record, with the restore added |
| **Remove permanently** | They're deleted from the directory. Coming back needs a new invitation, which creates a new account with separate history. Only people whose suspension is finished can be removed: sign-in off and, with spend caps on, their own cap at $0. | An offboarding record: email, groups, Admin Center role, spend at offboarding, who removed them, when and why. Spend history, logs and usage labelled with their email. |
| **Revoke invite** | The pending invitation is deleted, so the temporary password stops working. The cap set at invitation is removed. | An offboarding record |
| **Remove Admin Center access** | They can no longer open the Admin Center (within a minute) | Their Claude Desktop and Claude Code access, unchanged |

> [!WARNING]
> With spend caps off, a suspended person's existing Claude session keeps working until it expires,
> up to the gateway's session lifetime (`session.ttl_hours`, 1 hour by default). The confirmation
> sheet says so.

**To suspend someone**

1. Open their page, or select them on **People**.
2. Choose **Actions**, **Suspend…**.
3. (Optional) Choose a **Reason**: **Left the company**, **Role change**, **Security concern** or
   **Other**, and add a **Note** of up to 500 characters. Both go into the offboarding record and
   the audit log.
4. Read **What happens** and **What's kept**, then choose **Suspend**.

The results list each step for each person: **Sign-in**, **Sessions**, **Spend cap**,
**Admin Center access**. If a step didn't finish, the person shows **Finish suspending…** in
**Actions**. Run it to complete the suspension.

**To restore access**

1. Open the suspended person's page.
2. Choose **Actions**, **Restore access…**, then **Restore access**.

**To remove someone permanently**

1. Suspend them first.
2. Choose **Actions**, **Remove permanently…**.
3. Type their email address exactly (for several people, type how many) to turn on the button.
4. Choose **Remove permanently**.

> [!NOTE]
> A removed person's own $0 cap stays until every gateway session they could still have has expired:
> the latest suspension time plus the session lifetime. The step says until when. The Admin Center removes
> the cap after that time, the next time an admin opens **People** or **Spend limits**.

**To revoke an invitation**

1. Open the person's page (they show **invited · hasn't signed in**).
2. Choose **Actions**, **Revoke invite…**, then **Revoke invite**.

**Why an action is unavailable.** An action that doesn't apply stays in the menu, turned off, with
the reason under it:

| Reason | Meaning |
|---|---|
| "That's the admin (set at deploy)." | Nobody can offboard the admin from the Admin Center |
| "That's you." | You can't act on yourself |
| "Already suspended." / "Not suspended." | The action doesn't fit their state |
| "Hasn't accepted the invite. Revoke it instead." | Use **Revoke invite…** |
| "Suspend first. Remove is only for suspended people." | Suspend, then remove |
| "Finish the suspension first (Suspend)." | Sign-in was turned off outside the Admin Center, or the suspension's $0 cap step failed. **Suspend** finishes it; then remove |
| "Already accepted the invite." | There's no invitation to resend or revoke |
| "Sign-in is off. Restore access first." | Restore before you resend or give access |

## Acting on several people at once

**To act on a selection**

1. On **People**, select the people with the checkboxes. The bar above the table shows how many
   you selected.
2. Choose one of:
   - **Spend cap…**: sets each person's own cap. See [Setting spend limits](spend-limits.md).
   - **Add to group…** or **Remove from group…**. See [Managing groups](groups.md).
   - **Actions**: the same menu as on a person's page. An item that applies to only some of the
     selection says **Applies to N of M**; the others are listed as skipped in the confirmation.
3. Choose **Clear selection** when you're done.

## Exporting the list

Choose **Export CSV** on **People** to download the rows that match the current filter, in table
order. The file is named `gateway-people-<filter>-<timestamp>.csv` and has the columns `email`, `sub`,
`status`, `console`, `groups`, `policy`, `requests`, `errors`, `tokens`, `usd`, `todayUsd`, `mtd`,
`cap`, `signins`, `desktopFetches`, `managedFetches`, `client` and `lastSeen`.

---
**Previous:** [Getting around the Admin Center](console-basics.md) · **Next:** [Managing groups](groups.md)
