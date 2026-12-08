# Handling spend cap requests

> **Sample code, not for production use as is.** The Admin Center is a sample. See the
> [Disclaimer](../../README.md#disclaimer) in its README.

With spend cap requests on, anyone who uses Claude through the gateway can sign in to the Admin Center, see their
own monthly cap and spend, and ask for a higher cap. The admin approves or denies each request. This page covers both
sides, and the database that holds the requests.

**Topics**

- [How it works](#how-it-works)
- [Turning it on](#turning-it-on)
- [My spend: what people see and ask for](#my-spend-what-people-see-and-ask-for)
- [Deciding a request](#deciding-a-request)
- [Automatic approval](#automatic-approval)
- [What happens at the end of the month](#what-happens-at-the-end-of-the-month)
- [Notifications](#notifications)
- [Warning thresholds](#warning-thresholds)
- [The requests database](#the-requests-database)
- [Limits and checks](#limits-and-checks)

## How it works

- The gateway enforces the caps, as before: one cap per person, group or the organization, per period
  ([Setting spend limits](spend-limits.md)). Spend cap requests don't add a new kind of limit; an approval writes a
  person's own monthly cap.
- A person reaches the request form from **My spend** in the Admin Center, or from the link in the message the
  gateway shows when they reach their cap (with the gateway's `CONSOLE_URL` set, see below).
- The admin decides on **Models & spend › Cap requests**. Viewers see the same page read-only.
- Requests, decisions and notifications are kept in the Admin Center's own database (an Aurora Serverless v2
  PostgreSQL cluster), not in the gateway's.
- Requests are for the **monthly** cap. Daily and weekly caps still apply and show on Spend limits, but can't be
  requested.

## Turning it on

The operator sets these in the Admin Center's `.env` and runs `scripts/deploy.sh`:

| Setting | What it does |
|---|---|
| `CONSOLE_QUOTA_REQUESTS=true` | Turns the feature on and creates the database |
| `CONSOLE_ONBOARDING=true` (the default) | Needed for decisions: an approval writes a cap, like every cap change |
| `CONSOLE_QUOTA_DB_MAX_ACU` | Highest capacity of the database (default 2) |
| `CONSOLE_GATEWAY_VPC_ID` | The gateway's VPC, if the deploy can't find it by the gateway stack's tag. Not needed for an internal gateway |

Then, so the gateway's "spend limit reached" message links to the request form, set `CONSOLE_URL` to the Admin
Center's address (for example `https://admin.example.com`) in the gateway's `cdk/.env` and redeploy the gateway.
The message becomes "spend limit reached · resets Dec 1 · ask for a higher cap at https://admin.example.com/my/spend"
(the first part is the gateway's own, on gateway 2.1.319 and later).
Without it, the message stays "Contact the gateway operator to raise it."

To turn the feature off again, first lift the database's deletion protection, then set
`CONSOLE_QUOTA_REQUESTS=false` and deploy. The deploy removes the routes, the pages and the database, which leaves a
final snapshot that you keep or delete yourself:

```bash
aws rds modify-db-cluster --db-cluster-identifier claude-gateway-console-quota --no-deletion-protection --apply-immediately
```

The identifier is `<GATEWAY_NAME>-console-quota` (the stack's `QuotaDbClusterId` output).

## My spend: what people see and ask for

Everyone in the gateway's user pool can open the Admin Center. People who are neither the admin nor a viewer see
only **My spend** (`/my/spend`); the rest of the Admin Center refuses them. The admin and viewers find it at the same
address. Viewers ask for more, withdraw a request and read their own notices like anyone else; view-only access
covers the rest of the Admin Center, not their own spend.

My spend shows:

- a summary of the month: the share of the cap used (a ring, with marks at the warning thresholds and a dot for how
  far through the month it is), what's spent and left, and a status line (within the cap, on pace to reach it,
  close to it, or reached);
- the daily average so far, and where that average would end the month or the day it would reach the cap. These
  divide the gateway's spend so far by the days so far; they aren't a forecast, and they don't show in the first
  two days of the month or once the cap is reached;
- a warning at each [warning threshold](#warning-thresholds) the admin sets (90% and 98% of the cap unless changed),
  and a "you've reached your cap" message when requests are refused;
- for a cap raised for this month only, the date it ends (UTC) and what it goes back to;
- the request form, or an open request with its progress (which they can withdraw), earlier requests with the
  decision and the admin's note, their notifications, and a short summary of how their cap works.

To ask for more, they pick or enter the new monthly cap (suggestions at 1.5×, 2× and 3× the current one), choose
**The rest of this month** or **From now on**, and say why (20 to 500 characters). The admin sees that preference and
chooses the approval type. The form shows how many of the month's requests are left; once they're used, the page
says so instead of showing the form.

## Deciding a request

1. Open **Models & spend › Cap requests**. The sidebar shows how many are waiting. Waiting requests come first, oldest
   at the top, 50 to a page. Each row shows the person (name and email), their teams, what they asked for and how
   much more that is, the cap and spend when they asked, and their reason. Search finds a name, an email or words in
   the reason; the team filter narrows the list to one group. **Decided** and **All** show earlier requests.
2. Choose a request. The panel shows who asked, their teams, what they asked for and why, the cap and spend when they
   asked and now, and their earlier requests.
3. Choose how to approve:

   | Approval | What it writes | Later |
   |---|---|---|
   | **This month only** | Their own monthly cap, at the amount | At the start of next month (UTC) it goes back to what they had: their own earlier cap, or none, so their group or organization cap applies again |
   | **Standing cap** | Their own monthly cap, at the amount | Nothing: it's their cap now |
   | **No cap** | "No cap for this person", which overrides group and organization caps | Nothing |

4. Change the amount if you want something other than what they asked, and add a note if you like. They see it.
5. Choose **Approve** or **Deny**.

An approval applies from the person's next request. The gateway's own audit log records the cap change, and the
Admin Center's log records who decided.

If the person's cap changed since you opened the request (someone set it on Spend limits, for example), nothing is
written and the panel says so. Open the request again to see the new figures.

### Deciding several at once

Tick the waiting requests to decide (the box in the header ticks the whole page). The selection stays while you page,
search or filter, and the bar above the list shows how many are selected and how much more a month they ask for in
all. Choose **Approve…** or **Deny…**:

- **Approve** gives each person the amount they asked for. **As each asked** (the default) approves a request for the
  rest of the month as **This month only** and the others as **Standing cap**; or choose one of those for everyone.
  **No cap** is never given in bulk: open the request to exempt someone.
- **Deny** sends each person your note, so say why.

The panel lists every request, then what happened to each. A request whose cap changed since the person asked (a cap
set on Spend limits meanwhile, for example) is left alone, so a bulk approval never lowers anyone's cap; it stays
selected with the reason, and you open it to decide. The same goes for one someone else decided in the meantime, or
one the gateway refused. Large selections go 25 at a time; if a part runs long (a database waking up, a slow
gateway), it stops starting new decisions after 20 seconds and the rest come back as not tried, still waiting and
selected. Each decision is recorded and logged as if it was made on its own, plus one `console.quota.decision.bulk`
event per part with how many were decided.

## Automatic approval

Requests within limits the admin sets can be approved without waiting for anyone. It's off until the admin turns it
on in the **Automatic approval** panel on the Cap requests page (**Change**, then **Approve automatically when a request
is within these limits**). The limits, all checked when someone files a request:

| Limit | Meaning |
|---|---|
| **New cap at most** | The cap they ask for is at most this a month |
| **Increase at most ($)** and **(%)** | The rise over their current cap is at most this many dollars, and at most this share of the current cap; with both set, the lower wins |
| **Automatic approvals per person** | How many of a person's requests a month may be approved automatically (default 1); later ones wait |
| **Never automatic for these groups** | Members of these groups always wait for an admin |

Turning it on needs at least one of the first three limits, or every request would be approved. Empty means no limit
for that one.

A request within every limit is approved straight away: **This month only** if they asked for the rest of the month,
otherwise **Standing cap**. Removing a cap (**No cap**) is never automatic. The cap is written to the gateway, the
person is told, and the admin inbox gets **Approved automatically** with the details. A request outside a limit waits
in the queue as usual, with the reason (for example "above the $200.00 automatic limit") on the request.

**Requests per person a month** (default 3) is in the same panel: it limits filing, automatic or not.

Each save is a new version. An automatic approval records the version that approved it, and the request shows "by the
automatic-approval rules (version 4)". Every save is logged as a `console.quota.rules.saved` event with who changed it
and the rules before and after; each approval is logged as `console.quota.decision.auto_approved`. If someone else
saved in the meantime, nothing is saved and the panel shows what's there now. Changes apply to requests filed after
the save; requests already waiting stay with the admin.

An automatic approval writes a cap, so like every cap change it needs people management on
(`CONSOLE_ONBOARDING=on`). Without it the rules can't be changed, and rules saved earlier don't act: requests wait,
with the reason given. If the gateway refuses the cap write, the request waits too and the admin inbox gets
**Automatic approval failed**.

## What happens at the end of the month

For each **This month only** approval, the Admin Center restores the earlier cap in the first hours of the next
month. If the cap was changed by hand in the meantime, it leaves that change alone and tells you. If the gateway
refuses the change for a whole day, it tells you to set the cap by hand.

Requests still waiting when their month ends are marked **Expired**; the person can ask again.

## Notifications

Notifications appear in the Admin Center:

| Who | When |
|---|---|
| The admin | A new request; a request approved automatically; an automatic approval whose cap write failed; a request withdrawn; a temporary cap that couldn't be restored |
| The person | Their request was approved or denied (with the note); their temporary cap ended |

New requests, automatic approvals and withdrawals gather into one notice each while it's unread: "12 new spend cap
requests", with the latest one and how many are waiting, linking to the queue. Once you've seen it, the next request
starts a new notice. The admin's list on the Cap requests page shows the newest 10 (**Show more** for older ones) and
marks read only the notices it showed, once the list is on screen; a digest that gathered more in the meantime stays
unread. **Mark all read** clears the rest.

They're kept for 90 days. Email notifications, and notices when someone passes a warning threshold, come in a later
release; for now the warning shows on My spend.

## Warning thresholds

The admin chooses when people see a warning on My spend: up to 5 shares of each person's own cap, each a whole
percentage from 1 to 100. The defaults are 90% and 98%. An empty list turns the warnings off; reaching the cap is
always shown.

To change them, use the **Cap warnings** panel on the Cap requests page: choose **Change**, remove or add values, and
**Save**. Viewers see the values but can't change them. If someone else saved in the meantime, nothing is saved and the
panel shows what's there now. Every change is logged as a `console.quota.warnings.saved` event with who changed it
and the values before and after.

The thresholds apply to everyone, from their next page load. They don't change the warnings Claude Code shows on its
own.

## The requests database

The database is Aurora Serverless v2 PostgreSQL in the gateway's VPC. Only the Admin Center's functions reach it,
through the RDS Data API; its security group admits no traffic. RDS manages and rotates its password. It's encrypted,
backed up for 7 days and protected from deletion.

It pauses when nobody has used it for a while and wakes on the next request, which takes about 15 seconds; a page that
hits a paused database waits and then loads. To choose how soon it pauses, use the **Requests database** panel at
the bottom of the Cap requests page, beside **Cap warnings** (admin only):

| Pause after | When to pick it |
|---|---|
| 5 or 15 minutes | Lowest cost; more 15-second waits |
| 1 hour (default) | Pauses overnight and at weekends |
| 4 or 24 hours | Fewer waits during the working week |
| Never pause | No waits; costs the most (0.5 ACU around the clock) |

Each option shows a rough monthly estimate. Changing the setting wakes the database once. A later deploy that changes
the database's capacity settings resets the pause window to 1 hour.

## Limits and checks

- One open request per person, and at most 3 requests a month (withdrawn ones don't count).
- The amount must be above the current cap and at most $100,000 a month.
- People who are suspended can't ask; people with no cap at all have nothing to raise.
- At most 10 submissions a minute per person.
- The person is always the signed-in account: nobody can file or read requests for someone else.
