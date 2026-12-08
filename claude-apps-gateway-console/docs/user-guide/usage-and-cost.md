# Viewing usage and cost

Two pages answer "who uses what, and what does it cost?". **Usage** shows tokens, sessions and
estimated spend from Claude app telemetry. **Cost & invoice** shows what AWS bills, and splits it per
person.

Admin Center URLs: `/spend/usage`, `/spend/cost`

**Topics**
- [Three ways to count spend](#three-ways-to-count-spend)
- [Viewing usage](#viewing-usage)
- [Viewing cost and the invoice](#viewing-cost-and-the-invoice)

## Three ways to count spend

The Admin Center shows three figures for spend. They differ on purpose, and each panel says which one it
uses:

| Lens | Source | Use it for |
|---|---|---|
| **Telemetry estimate** | Claude apps report their own token use and a USD estimate at list price (`claude_code.cost.usage`) | Usage trends per person and model, over any time range |
| **Gateway meter** | The gateway prices every request at the [model catalog's rates](models.md#changing-a-models-price-or-label) | What [spend caps](spend-limits.md) are enforced against, month to date |
| **Bedrock invoice** | AWS Cost Explorer, for Amazon Bedrock in the whole account | What AWS actually bills. It lags 8 to 24 hours. |

> [!NOTE]
> Telemetry covers only the apps that export it through the gateway. People whose apps don't send
> telemetry aren't in the telemetry figures, but their requests still count in **Requests** and on
> the meter. To see who sends it, use [Telemetry](clients.md#checking-telemetry).

## Viewing usage

**Usage** follows the time range.

| Panel | Shows |
|---|---|
| **Tokens**, **Requests**, **Estimated spend**, **Sessions** | Totals for the range. Tokens include input, output, cache read and cache write. Requests come from the gateway's audit log. Estimated spend is the client's list-price estimate, not the invoice. |
| **Tokens by model** | Tokens over time, stacked by model. Choose a model in the legend to hide it. |
| **Model mix** | Each model's share of tokens, and the split between input, output, cache read and cache write |
| **Top people** | Everyone with telemetry in the range, ranked |

**To rank people**

1. In **Top people**, for **Rank by**, choose cost, tokens, sessions or requests.
2. Choose how many to show, and the chart or table view.
3. Choose **See all** to open **People** sorted the same way.

The table adds each person's share, their meter spend this month against their cap, and their top
models. A person shown as **Not in directory** has telemetry but no Cognito user, for example
someone who was removed.

## Viewing cost and the invoice

**Cost & invoice** needs Cost Explorer enabled in the account. Only the per-person table and the
telemetry lens follow the time range; the Bedrock and stack figures always cover 30 days.

| Card or panel | Shows |
|---|---|
| **Bedrock · 30 days** | The account's Bedrock bill for the last 30 days, all callers |
| **Bedrock · month to date** | The calendar month so far, in UTC |
| **Gateway infrastructure · 30 d** | ECS, the load balancer, RDS and other resources tagged with the gateway stack. Needs the stack's cost allocation tag activated in Cost Explorer; otherwise it says **stack tag not activated**. |
| **Bedrock invoice · daily** | The Bedrock bill per UTC day |
| **By usage type (30 d)** | The invoice's line items for Bedrock |
| **Cost by user — three lenses** | Each person's telemetry estimate, meter spend and estimated share of the invoice |
| **Gateway stack cost by service** | The stack's cost split by AWS service |
| **AWS Budgets in this account** | Your budgets, with limit, actual and forecast |

**Invoice share (est.)** splits the account's Bedrock invoice between people in proportion to their
telemetry. It covers whole days up to yesterday and shows **pending** while Cost Explorer catches up.
Because the invoice is account-wide, it includes any other Bedrock use in the account.

> [!TIP]
> For alerts, create an AWS Budget filtered to Amazon Bedrock. It appears in
> **AWS Budgets in this account**.

---
**Previous:** [Setting spend limits](spend-limits.md) · **Next:** [Managing Claude apps](clients.md)
