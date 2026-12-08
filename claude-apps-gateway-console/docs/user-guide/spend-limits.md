# Setting spend limits

Spend limits are the gateway's budget controls: daily, weekly and monthly caps in US dollars, for
one person, a group or everyone. When a person reaches a cap, the gateway refuses their requests
until the period resets or an admin raises the cap. Caps are live: a change applies to a person's
next request, with no deploy.

Admin Center URL: `/spend/limits`

With spend cap requests on, people can also ask for a higher monthly cap from **My spend**, and you decide on
**Cap requests**: see [Handling spend cap requests](spend-requests.md).

**Topics**
- [How caps apply](#how-caps-apply)
- [Before you begin](#before-you-begin)
- [Reading the Spend limits page](#reading-the-spend-limits-page)
- [Setting a cap](#setting-a-cap)
- [Changing or removing a cap](#changing-or-removing-a-cap)
- [Setting the cap for new people](#setting-the-cap-for-new-people)
- [Viewing every cap and its history](#viewing-every-cap-and-its-history)
- [Exporting spend](#exporting-spend)
- [Settings that only the gateway can change](#settings-that-only-the-gateway-can-change)

## How caps apply

| Rule | Detail |
|---|---|
| Three scopes | A person's own cap, a group cap, and an organization cap for everyone |
| The narrowest wins | A person's own cap beats group and organization caps. A group cap beats the organization cap. |
| Several groups | When a person is in several groups with caps, the lowest or the highest applies, depending on the gateway's `admin.group_limit_mode` (`min` or `max`). **Spend limits** shows which. |
| Per person | Group and organization caps apply to each member separately. They aren't shared pools. |
| Three periods | **Daily**, **Weekly** and **Monthly**, in UTC; weeks start on Monday. Each period is enforced on its own, so a weekly cap works alongside a monthly one. |
| Amounts | US dollars, up to two decimals. **$0** stops all of a person's requests. An empty amount removes the cap. |
| What's measured | The gateway's spend meter: tokens priced at the [model catalog's rates](models.md#changing-a-models-price-or-label). It's an estimate, not the AWS invoice. |
| At the cap | The gateway refuses the request with HTTP 429 and logs `spend.blocked`. Nobody is suspended. Claude Code warns people at 75% and 95% of their cap. |

## Before you begin

- Caps need the gateway's admin API (the `admin:` block in `gateway.yaml` and its keys). Without it,
  the page shows **Live caps unavailable** and what the gateway has configured.
- Setting caps needs the **admin** role and people management on. Viewers see every figure, with the
  edit actions turned off and "Admins only. You're signed in as a viewer."
- Suspended people's caps belong to offboarding: the Admin Center sets them to $0 and restores them. You
  can't edit them here. See [Offboarding people](people.md#offboarding-people).

## Reading the Spend limits page

Choose **Daily**, **Weekly** or **Monthly** at the top to pick the period the page shows.

| Card | Shows |
|---|---|
| **Spent today**, **Spent this week** or **Spent this month** | Everyone's metered spend for the period |
| **At 75% of a cap or more** | People at 75% or more of the cap that applies to them, and the highest. Suspended people and $0 caps aren't counted. |
| **Caps** | How many caps exist for people, groups and the organization, and the message people see when blocked |
| **New people get** | The monthly cap for people invited from the Admin Center, and what happens if spend tracking fails: **stop requests** or **keep working** |

**Spend against caps** lists everyone in the directory, plus anyone else with spend:

| Column | Shows |
|---|---|
| **Person · groups** | The person and their groups |
| **Spend** | Their metered spend this period |
| **Cap · from** | The cap that applies and where it comes from: the person, a group, or the organization |
| **Used** | A bar for the share used, **no cap**, **blocked · $0 cap**, or a suspended badge |

Filter with **All**, **Capped**, **At 75%+**, **No cap** and **Suspended**, or search by name.

**Caps** lists the first 8 caps for the period: the organization, then groups by size, then people.
**Recent changes** shows the six newest cap changes. One change to many people (a cap set for 49 people at once) is
one line, "Set caps on 49 people"; **Cap history** lists each person's entry.

> [!IMPORTANT]
> If a model has no price row, the page warns that it's metered at the default rate, not its real
> rate, so spend and caps for that model are off. Add its rates on [Models](models.md#changing-a-models-price-or-label).

## Setting a cap

**To set a cap**

1. On **Spend limits**, choose **Set a cap**. You can also start from a row's **⋯** menu, from
   **Spend cap…** on **People**, from a person's page, or from a group's panel; the scope is then
   filled in.
2. For **Who**, choose:
   - **People**: pick up to 200 people. Each gets their own cap.
   - **A group**: pick one group. Each member gets the cap.
   - **Everyone**: the organization cap.
3. For **Period**, choose **Daily**, **Weekly** or **Monthly**.
4. Enter the amount in US dollars, for example `50` or `12.50`. Leave it empty to remove the cap.
5. Review **What changes**, which updates 0.4 seconds after you stop typing. It lists each affected
   person's cap before and after, their spend, and who would be stopped.
6. Choose the button. Its label says what it does, for example **Set cap for 3 people**,
   **Set group cap** or **Set organization cap**.

> [!WARNING]
> If anyone has already spent more than the new cap, the button turns red and says so, for example
> **Set cap and stop 2 people**. Their requests are refused from the next one until the period
> resets.

The change applies to each person's next request. The sheet shows the results, then closes after 2
seconds when everything succeeded. Use **View change** in the notification to see it in the history.

**If someone changed the cap meanwhile.** The Admin Center sends the cap it read when you opened the
sheet. If it changed since, nothing is sent and the sheet shows the new value and who changed it.
Choose **Use $X and close** to keep theirs, or **Set $Y anyway**.

**If it takes long.** After 10 seconds the sheet offers **Keep waiting** or
**Close and notify me when done**.

## Changing or removing a cap

**To change or remove a cap**

1. In **Spend against caps**, choose the **⋯** menu on the person's row. The menu header shows the
   cap that applies to them and where it comes from.
2. Choose one of:
   - **Change cap…** or **Remove their cap…**, for their own cap
   - **Give them their own cap…**, when the cap comes from a group or the organization
   - **Change the `<group>` cap…** or **Change the organization cap…**
3. For a removal, the dialog says what applies afterwards: a group cap, the organization cap or no
   limit. If they're already over that cap, their requests are refused from the next one. Choose
   **Remove cap**.

You can also change or remove a cap from its **⋯** menu in **Caps** or **All caps**.

## Setting the cap for new people

Each person invited from the Admin Center starts with a monthly cap. The operator sets the first value at
deploy (`CONSOLE_DEFAULT_MONTHLY_CAP_USD`, default $10).

**To change the cap for new people**

1. On **Spend limits**, on the **New people get** card, choose **Settings →**.
2. Under **Monthly cap for new people**, enter an amount, or leave it empty for no cap.
3. Choose **Save**.

People already in the pool keep their cap. The panel shows who changed the value last and when.

## Viewing every cap and its history

| Panel | How to open | Shows |
|---|---|---|
| **All caps** | **All N caps →** under **Caps** | Every cap the gateway enforces, filterable by **People**, **Groups** and **Everyone**, with notes such as **never signed in** or **blocked · $0 cap** |
| **Cap history** | **All N changes →** under **Recent changes**, or **Cap history** in a menu | Every change the gateway recorded, newest first: who, what, before and after. Filter by person or group, by **Set**, **Changed** or **Removed**, and by period. **Record** shows the raw entry. |

Changes made by the Admin Center appear with the actor **Admin Center**.

## Exporting spend

Choose **Export CSV** on **Spend against caps**. The Admin Center builds the file from every matching
row, not only the visible page, and names it `gateway-spend-<period>-<filter>-<timestamp>.csv`.

## Settings that only the gateway can change

**Settings →** also lists three gateway settings, read-only. Each is an edit to `gateway.yaml` and a
gateway redeploy:

| Setting | `gateway.yaml` key |
|---|---|
| The message people see when they reach a cap | `admin.blocked_message` |
| Whether requests stop when spend tracking is unavailable | `enforcement.fail_closed_on_error: true` or `false` |
| Whether the lowest or highest of several group caps applies | `admin.group_limit_mode: min` or `max` |

---
**Previous:** [Managing models](models.md) · **Next:** [Viewing usage and cost](usage-and-cost.md)
