# Managing models

The model catalog is the list of models the gateway serves. For each model it holds the Bedrock
inference profile the gateway calls and the rates the spend meter charges. Policies then decide who
gets which of these models.

Admin Center URL: `/spend/models` · one model: `/spend/models/<id>`

**Topics**
- [Before you begin](#before-you-begin)
- [Reading the catalog](#reading-the-catalog)
- [Checking whether a model is callable](#checking-whether-a-model-is-callable)
- [Sending a test call](#sending-a-test-call)
- [Adding a model](#adding-a-model)
- [Changing a model's price or label](#changing-a-models-price-or-label)
- [Removing a model](#removing-a-model)
- [Offering a model in policies](#offering-a-model-in-policies)
- [Viewing one model](#viewing-one-model)

## Before you begin

- Changing the catalog needs the **admin** role and configuration editing on. Viewers see
  **Edit catalog** turned off with **Admins only**.
- Catalog changes are part of `gateway.yaml`, so they reach people through
  [the change flow](changes-and-deployment.md#the-change-flow): check, save, build, deploy.
- A test call spends a few tokens, so only the admin can send one.

## Reading the catalog

The cards at the top summarize the catalog:

| Card | Shows |
|---|---|
| **Models offered** | How many models the catalog lists, and how many are callable |
| **Default model** | The first model in each policy's list, which Claude apps pick when a person hasn't chosen one |
| **Requests** | Gateway requests in the time range, and how many models they used |
| **Upstream** | Where model calls go, and in what failover order |

The **Catalog** table lists each model:

| Column | Shows |
|---|---|
| **Model · profile** | The label, gateway ID and Bedrock inference profile. A star marks a policy's default model. |
| **Bedrock** | Whether the model is callable. See the next section. |
| **Offered in** | The policies that list it, or **nowhere** |
| **$ / Mtok in · out** | What the spend meter charges per million input and output tokens, or **list price** when there's no override |
| **Requests · share** | Requests in the time range and their share of all requests |

With more than 8 models, filters appear: **Not callable**, **Offered nowhere** and
**No requests · `<range>`**.

Choose a model to open its panel: the Bedrock checks, the meter's rates with a comparison to the AWS
price list, the policies that offer it, and its requests, errors and latency.

**Routing** shows how the gateway reaches Bedrock: the upstreams, how they authenticate, where the
profiles route to, failover order, the account's data retention mode, and whether the gateway's
built-in models are added. **Who gets which model** lists each policy's models and default.

## Checking whether a model is callable

The Admin Center checks each model when the page loads. **Callable** means all three are true:

- The Bedrock inference profile exists and is `ACTIVE`.
- The gateway's task role may invoke it (an IAM policy simulation).
- The account's Bedrock data retention mode meets the model's requirement.

| Bedrock column | Meaning | What to do |
|---|---|---|
| **Callable** | All three checks pass | — |
| **Profile not found** or **Profile `<status>`** | The profile isn't in this account or isn't active | Check the profile ID and Bedrock model access in the Region |
| **IAM denies InvokeModel** | The gateway's task role can't call it | Allow `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the profile for the gateway task role |
| **Needs `<mode>`** | The model needs a data retention mode the account doesn't have | See the important note below |
| **IAM unknown**, **Retention mode unknown**, **Unknown** | A check couldn't run | A check that couldn't run never reads as callable. Reload later. |

> [!IMPORTANT]
> Some models, such as Claude Fable 5, need the account's Bedrock data retention mode set to
> `aws_review` in the Region. That setting is account-wide: AWS keeps prompts and outputs for up to
> 30 days for human review. Get approval before you change it.

## Sending a test call

**To test a model**

1. Choose the model, then **Send a test call**. Or, on the model's page, under **Reachability**,
   choose **Send a test call**.
2. The Admin Center sends a 5-token Bedrock Converse call to the model's inference profile and shows
   **Reachable · N ms** or **Failed** with Bedrock's message.

The test uses the Admin Center's credentials, not the gateway's. A result is kept for 10 minutes;
**Run again** always makes a new call.

## Adding a model

You add models to a *catalog draft*, which can hold several changes.

**To add a model**

1. On **Models**, choose **Edit catalog** (or **Continue catalog draft**).
2. Choose **Add model**. The **Add a model** sheet has three steps: **Model**, **Ready & priced**,
   **Offer**.
3. In **Model**, choose a model from **Available on Bedrock in this account**, which lists the
   Anthropic inference profiles not yet in the catalog. Then choose the **Profile type**:

   | Profile type | Where requests can go |
   |---|---|
   | **Global** | Any commercial AWS Region |
   | **Geographic** | Regions in this geography, listed on the card |
   | **In-region** | This Region only |

   If the profile isn't listed, choose **Enter a profile id** (after "Not listed?") and enter it, for example
   `us.anthropic.claude-sonnet-5-5`. Check the **Gateway id**, which clients and policies use
   (lowercase and unique), and the **Label** shown in Claude Desktop's model picker.
4. In **Ready & priced**, review the checks: the profile, IAM, data retention and, when one is
   enforced, the Bedrock guardrail. A blocking check stops you here; the others let you add the
   model and fix it in AWS later (until then, calls to it fail or aren't checked by the guardrail).
   (Optional) Choose **Run** next to **Test call** to send 5 tokens.
5. Check the four rates under **Price for the spend meter**: **Input**, **Output**, **Cache read**
   and **Cache write (1 h)**, in US dollars per million tokens. They're filled in from the AWS price
   list. Edit a rate for private pricing; each must be above 0 and at most 10000.
6. In **Offer**, choose **Add to policies** and select the policies that should get the model, or
   **Catalog only**. A model added to a policy goes at the end of its list, so nobody's default
   changes.
7. Choose **Add to catalog draft**.
8. Choose **Review & publish** and follow [the change flow](changes-and-deployment.md#the-change-flow).

> [!NOTE]
> A policy can list only a model that the *saved* catalog has. So the policies you selected in step 6
> get their own draft right after you save the catalog: choose **Offer the new model in policies…**
> on the saved-version card, then save that draft too. Build and deploy once, after both are saved.

## Changing a model's price or label

**To change a model**

1. Choose **Edit catalog**, then the model's row to expand it.
2. Change the **Label**, the **Upstream model** (the inference profile), or the four
   **Spend meter $ / Mtok** rates. The gateway ID of an existing model can't change, because
   policies refer to it.
3. The row compares each rate with the AWS price list: **matches AWS**, **Custom** (with **Reset**),
   **No price row** (with **Use AWS price**) or **Not in the AWS price list**.
4. Choose **Review & publish** and follow [the change flow](changes-and-deployment.md#the-change-flow).

If you change a model's profile, the row offers to switch its rates to that profile type's AWS rates
(**Update**) or keep them (**Keep rates**).

> [!NOTE]
> The meter's rates decide what [spend caps](spend-limits.md) measure. A model with no price row is
> metered at the gateway's default rate, and **Spend limits** warns about it.

## Removing a model

**To remove a model**

1. Make sure no policy offers it. **Remove from the catalog** stays off while a policy does, and says
   which: "Offered by `<policy>`. Remove it from that policy first."
2. Choose **Edit catalog**, then the row's **⋯** menu, **Remove from the catalog**. The row shows
   **Removed** with **Undo** until you save. Its price row is removed too.
3. Choose **Review & publish** and follow [the change flow](changes-and-deployment.md#the-change-flow).

**Listed models only** and **Also gateway built-ins** at the top of the draft choose whether the
gateway also serves its built-in models at its built-in rates. This example ships with built-ins off.

## Offering a model in policies

To give an existing catalog model to more people, edit their policy:

1. Open the policy on **Policies** and choose **Edit policy**.
2. In **Access & models**, add the model to **Models offered**. The first model in the list is the
   policy's default.
3. Follow [the change flow](changes-and-deployment.md#the-change-flow).

## Viewing one model

Choose **Open model page →** in a model's panel, or go to `/spend/models/<id>`.

| Section | Shows |
|---|---|
| **Usage** | Gateway requests, errors and p50 latency in the time range, and tokens per day over a fixed 14 days from client telemetry |
| **Bedrock** | The profile, its scope and routing, IAM, data retention, and Bedrock's CloudWatch metrics: invocations, throttles, tokens, latency |
| **Reachability** | The test call. It runs only when you choose it, never on page load. |
| **Policies** | **Offered by** and **Default for** |

---
**Previous:** [Making and deploying changes](changes-and-deployment.md) · **Next:** [Setting spend limits](spend-limits.md)
