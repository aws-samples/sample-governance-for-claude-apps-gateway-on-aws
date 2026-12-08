# Getting around the Admin Center

This page covers what works the same on every page: signing in, sessions, the navigation pane, search,
the time range and sharing links.

**Topics**
- [Signing in](#signing-in)
- [Sessions and signing out](#sessions-and-signing-out)
- [The navigation pane](#the-navigation-pane)
- [The top bar](#the-top-bar)
- [Jumping to a page, person or policy (⌘K)](#jumping-to-a-page-person-or-policy-k)
- [Choosing a time range](#choosing-a-time-range)
- [Sharing a view](#sharing-a-view)
- [Working with tables](#working-with-tables)
- [Reading a panel](#reading-a-panel)

## Signing in

The Admin Center signs you in with the same account you use for Claude apps, through the gateway's
Amazon Cognito pool.

**To sign in**

1. Open the Admin Center URL. The page shows **Admin Center** and a **Sign in** button.
2. Choose **Sign in**.
3. On the sign-in page, enter your email address and password.

The Admin Center returns you to the page you started from. Your session belongs to this browser tab: a
new tab starts its own session.

If sign-in doesn't take you into the Admin Center, you see one of these pages:

| Page | Meaning | What to do |
|---|---|---|
| **No Admin Center access** | Your account can use Claude Desktop, but it isn't in an Admin Center group | Ask the admin for view access, then choose **Sign out** and sign in again |
| **Sign-in failed** | Cognito returned an error, shown on the page | Choose **Try again** |
| **Couldn't check your access** | The Admin Center couldn't confirm your role just now | Wait a moment, then choose **Try again** |

> [!NOTE]
> Setting up Claude Desktop doesn't need the Admin Center. The link **Open the setup page** at the bottom of
> the sign-in page opens the public [setup page](clients.md#the-setup-page) at `/connect`.

## Sessions and signing out

The operator sets two limits when deploying the Admin Center. By default:

| Limit | Default | What happens |
|---|---|---|
| Idle | 60 minutes | Two minutes before the limit, a **Still there?** dialog counts down. Choose **Stay signed in** to keep working, or **Sign out**. Only keyboard, pointer, scroll and touch input count as activity; background refreshes don't. |
| Maximum | 12 hours | You sign in again, however active you are |

When a session ends, the sign-in page says **Session timed out** and why. After you sign in, you
return to the page you were on.

**To sign out**

- In the navigation pane, under your email address, choose **Sign out**.

Signing out revokes your refresh token and ends your Cognito session. The page then says
**You're signed out.**

## The navigation pane

The navigation pane lists every page, in five sections:

| Section | Pages |
|---|---|
| — | **Overview** |
| **Activity** | **Health**, **Logs** |
| **Access** | **People**, **Groups**, **Policies**, **Sign-in**, **Network** |
| **Clients** | **Apps & versions**, **Rollout**, **Telemetry** |
| **Models & spend** | **Models**, **Usage**, **Spend limits**, **Cost & invoice** |
| **Platform** | **Deployment**, **Security**, **Admin API**, **Configuration** |

The top of the pane shows **Admin Center**, the Region and the gateway version. Hover over it for
the stack, account and image tag. The bottom shows your email address, your
[role label](what-is-the-console.md#optional-capabilities) and **Sign out**.

**Badges.** Two pages can show a badge in the pane:

| Page | Badge | Meaning |
|---|---|---|
| **Sign-in** | **Setup** | The gateway can't read Cognito groups, so no group policy can match anyone. See [Groups claim not set](troubleshooting.md#group-policies-match-nobody). |
| **Deployment** | **N ahead** | N saved versions aren't running yet |
| **Deployment** | **Outside** | The running image's config isn't a saved version: it was deployed outside the Admin Center |
| **Deployment** | **Drift** | The running image wasn't built from the saved `gateway.yaml` |

**To collapse or expand the navigation pane**

- Choose **Collapse sidebar** at the top of the pane, or press ⌘\ (Ctrl+\ on Windows and Linux).
  The pane becomes a rail of icons, and badges become dots. The Admin Center remembers your choice.

On screens narrower than 1200 pixels the pane collapses to the rail by itself. Narrower than 768
pixels it becomes a drawer: choose **Open navigation** at the top left to open it.

## The top bar

| Control | What it does |
|---|---|
| **Jump to a page, person or policy** | Opens the search palette. See the next section. |
| Health pill: **Healthy**, **Degraded** or **Down** | The gateway's state. Hover for the reasons. |
| **Refresh all** | Reloads every panel on the page |
| **Compact tables** | Tightens the rows of every table so more fit on the screen (People: 10 or 11 rows instead of 8 or 9 on a 1000 px tall window). The Admin Center remembers your choice. |
| **Toggle theme** | Switches between light and dark. The Admin Center remembers your choice. |

## Jumping to a page, person or policy (⌘K)

**To find something**

1. Press ⌘K (Ctrl+K), or choose **Jump to a page, person or policy**.
2. Type part of a name. The palette lists matching pages, policies and models. After two
   characters it also lists up to 8 people whose email address or user ID matches, and
   **See all N matches in People**.
3. Choose a result, or use the arrow keys and press Enter.

The palette also offers saved views:

| Group | Entries |
|---|---|
| **Logs** | **Errors (≥400)**, **Sign-in funnel**, **Denied access**, **Config loads**, **Desktop bootstraps** |
| **Go to** | **Version history**, **What clients receive (Desktop / Claude Code / MCP)**, **MDM files**, **Apps & versions**, **Spend caps**, **Spend to date**, **Per-user cost** |

## Choosing a time range

Pages that show activity have a **Time range** control at the top right: **1h**, **6h**, **24h**,
**7d** or **30d**. The default is **24h**. The range applies to every panel on the page unless a
panel says otherwise (for example **Requests by hour** on **Health** always covers 7 days).

Pages with a time range: **Overview**, **Health**, **Logs**, **People** and a person's page,
**Sign-in**, **Network**, **Apps & versions**, **Rollout**, **Telemetry**, **Models** and a model's page,
**Usage**, **Cost & invoice**, **Security**.

Pages without one show the current state: **Groups**, **Policies**, **Spend limits** (which has its
own **Daily**, **Weekly** and **Monthly** control), **Deployment**, **Admin API**, **Configuration**.

When you move between pages, the Admin Center keeps your time range and nothing else.

## Sharing a view

The URL holds what you're looking at: the time range, filters, the sort order, an open panel. Copy
the URL to share the exact view with someone who has Admin Center access. For the parameters each page
accepts, see the [Admin Center page reference](page-reference.md).

To open the Admin Center in a fixed theme once, add `?theme=light` or `?theme=dark` to the URL; for table density,
`?density=compact` or `?density=comfortable`.

## Working with tables

Most tables work the same way:

- **Search** filters the rows as you type.
- **Columns** shows and hides columns. Some columns start hidden; empty columns hide themselves.
- Choose a column header to sort by it. Choose it again to reverse the order.
- Tables show 25 rows a page.
- **Export CSV** downloads the rows that match the current filters, in table order.
- Choose a row to open its detail page or panel. **←** at the top of a detail page returns to the
  list with your filters.

On narrow screens, tables fold related columns into one and show fewer columns.

## Reading a panel

Panels carry three kinds of extra information:

- A **source line** names where the numbers come from, for example
  `CloudWatch: claude_code.token.usage` or `gateway admin API · GET /v1/organizations/spend_limits`.
- An **ⓘ** next to a figure explains how it's counted.
- A **propagation** badge on configuration panels says when a change takes effect:
  **Live**, **Redeploy**, **Redeploy (CDK)** or **MDM**. See
  [How a change reaches people](what-is-the-console.md#how-a-change-reaches-people).

The Admin Center doesn't show scores or findings that nothing re-checks: what you see is read when the
page loads or refreshes.

---
**Previous:** [Setting up the Admin Center](setting-up.md) · **Next:** [Managing people](people.md)
