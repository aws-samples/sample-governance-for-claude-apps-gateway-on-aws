# Managing policies

A policy decides which models a person may use and which settings their Claude apps get: tool
permissions, connectors, Claude Desktop features, telemetry tags. Policies live in `gateway.yaml`
under `managed.policies`.

Admin Center URL: `/access/policies` · one policy: `/access/policies/<index>`

**Topics**
- [How policies work](#how-policies-work)
- [Before you begin](#before-you-begin)
- [Viewing who gets which policy](#viewing-who-gets-which-policy)
- [Viewing a policy](#viewing-a-policy)
- [Creating a group policy](#creating-a-group-policy)
- [Editing a policy](#editing-a-policy)
- [Duplicating, deleting and reordering policies](#duplicating-deleting-and-reordering-policies)
- [Importing and exporting a policy](#importing-and-exporting-a-policy)
- [Restoring an earlier version of a policy](#restoring-an-earlier-version-of-a-policy)
- [Checking what devices received](#checking-what-devices-received)

## How policies work

- **First match wins.** The gateway checks policies from top to bottom and applies the first one
  that matches a person. A policy matches by Cognito group, by email domain, or both.
- **The base policy is last.** It matches everyone (`match: {}`), so it catches anyone no other
  policy matched. Every other policy *inherits* from it and only lists what it changes.
- **Put narrower policies first.** A policy listed below a broader one that matches the same people
  never applies. The Admin Center calls such a policy *shadowed*.
- **Two delivery paths.** Claude Desktop fetches its configuration from `/user/bootstrap`, and only
  when the policy has a `desktop:` block (**Serve Desktop config**). Claude Code fetches its managed
  settings from `/managed/settings`.
- **What the gateway enforces itself.** The model list is checked by the gateway on every request.
  Most other settings are applied by the app on the device.
- **Changes need a deploy.** Policies are part of `gateway.yaml`, which is baked into the gateway
  image. A change reaches people after you save a version, build its image and deploy it. See
  [Making and deploying changes](changes-and-deployment.md).

## Before you begin

Changing policies needs the **admin** role and configuration editing on
(`CONSOLE_MANAGED_EDITING=true`, or the local development server). Otherwise every policy page is
read-only, and **Export YAML** is the only action.

## Viewing who gets which policy

The **Who gets which policy** table lists policies in the order the gateway checks them:

| Column | Shows |
|---|---|
| **Order** | The position. The base is pinned **last**. |
| **Policy** | The policy's name |
| **Matches** | The match rule: groups, email domain, or `match: {}` for the base |
| **Changes from base** | What the policy sets differently, or **nothing; same as base** |
| **People** | How many people it applies to, **at most N** when some of them match an earlier policy, or **unknown** |

The page warns you when the order can't work:

| Warning | Meaning |
|---|---|
| "The base isn't last…" | Policies after the base can never be selected. Move them above it. |
| "No match: {} base…" | People who match no policy get every catalog model and no managed settings, and Claude Desktop gets a 404 from `/user/bootstrap`. The warning says how many people that affects today. |
| "Group policies can't match anyone yet…" | The gateway doesn't read Cognito groups. See [Group policies match nobody](troubleshooting.md#group-policies-match-nobody). |

When configuration editing is on and drafts exist, **Drafts** lists them with their author, last edit,
number of changes and state (for example **not checked**, **check passed · ready to save**,
**needs update**). Choose **Continue →** to open a draft, or **Discard** to delete it.

## Viewing a policy

Choose a policy to open it. The header shows how many people it applies to, its match rule and its
place in the order. The page has four tabs.

**Settings.** The left column lists **Overview** and six sections, each with the number of settings
it configures:

| Section | Applies to | Examples of settings |
|---|---|---|
| **Access & models** | Claude Desktop and Claude Code | **Models offered**, **Model discovery** |
| **Tools & permissions** | Claude Code, plus Claude Desktop where noted | **Pre-approved tools**, **Always ask**, **Denied tools**, **Starting permission mode**, **Sandbox allowed domains**, **Desktop tool policy** |
| **Connectors** | Claude Desktop and Claude Code | **Managed MCP servers**, **Allowed MCP servers**, **Denied MCP servers**, **Desktop extensions**, **Signed extensions only** |
| **Claude Code runtime** | Claude Code only | **Environment (non-telemetry)**, **API key helper**, **Status line** |
| **Claude Desktop app** | Claude Desktop only | **Chat**, **Cowork**, **Code**, **Banner**, **Disable auto-updates**, retention days, **Token soft cap** |
| **Telemetry & cost attribution** | Claude Code, plus Claude Desktop for encoding | **Cost tag (team.id)**, **Traces for this group**, **Export directly to a collector** |

A section opens on **Configured**, the settings this policy sets. Choose **All** to see every
setting, including those inherited from the base and those at the client's default. Use
**Search settings** to find a setting by its label, description or key, such as `desktop.banner`.

Settings that are the same for every policy, such as sign-in, network access, telemetry destinations
and spend caps, aren't here. **Same for every policy** links to their pages.

**Status.** For each person the policy applies to: when Claude Desktop and Claude Code last fetched
their settings, their app versions, and denied fetches. Filter by **Fetched**, **Never fetched**,
**Behind** or **Denied**.

**What clients receive.** The exact payload each app gets: **Claude Desktop · /user/bootstrap** or
**Claude Code · /managed/settings**, either **Full** or as a **Diff vs base**.

**History.** Every saved version that changed this policy, with the diff. See
[Restoring an earlier version of a policy](#restoring-an-earlier-version-of-a-policy).

Each tab and section has its own link. Add `#status`, `#clients` or `#history` for a tab, or
`#access`, `#tools`, `#connectors`, `#runtime`, `#desktop` or `#telemetry` for a section.

## Creating a group policy

Create the [group](groups.md#creating-a-group) first. **Create group** can open this draft for you.

**To create a group policy**

1. On **Policies**, choose **New group policy**. A draft opens on its first step.
2. In **Basics**, enter a name of up to 60 characters, for example `Engineering`.
3. Go through the six sections and set only what this group should get differently from the base.
   Choose **Add a setting** in a section to set one. In **Claude Desktop app**, select
   **Serve Desktop config** if Claude Desktop should get configuration from this policy.
4. In **Assignment**, pick the groups the policy matches, or type a group name. You can also match
   an email domain, such as `example.com`. Use **Earlier** and **Later** to place the policy in the
   order.
5. Choose **Review + create** and follow [the change flow](changes-and-deployment.md#the-change-flow):
   run the gateway check, save the version, build the image and deploy it.

The draft saves as you type. Errors show as red counts on the sections; the gateway check can't run
until they're fixed.

## Editing a policy

**To edit a policy**

1. Open the policy and choose **Edit policy**. If you already have a draft for it, the button says
   **Continue draft**.
2. Change the settings. The draft saves 0.7 seconds after you stop typing.
3. Choose **Review & publish** and follow [the change flow](changes-and-deployment.md#the-change-flow).

To give a policy a new model, the model must be in the catalog first. See
[Offering a model in policies](models.md#offering-a-model-in-policies).

## Duplicating, deleting and reordering policies

| Task | Steps |
|---|---|
| Duplicate | Open the policy, choose **More actions**, **Duplicate**. The copy has the same settings and no match rule (a copy of the base becomes a group policy). Set its **Assignment**. |
| Delete | Open the policy, choose **More actions**, **Delete…**. The draft explains that its people fall through to the next policy that matches them, usually the base. The base can't be deleted. |
| Reorder | On **Policies**, choose **Reorder**. Focus a row and press Alt+↑ or Alt+↓ to move it; put narrower policies first. The base stays last. Needs two or more group policies. |

Each of these opens a draft. Nothing changes until you save the version, and nothing reaches the
gateway until you deploy it.

## Importing and exporting a policy

- **Export YAML** on a policy's page downloads `policy-<index>.yaml`, the policy as a `gateway.yaml`
  block. It's available to viewers too.
- **Import** on **Policies** reads such a file into a new draft. The file must hold one policy with a
  `match:` block, and only one Claude Code block.

## Restoring an earlier version of a policy

**To restore a policy as it was**

1. Open the policy and choose the **History** tab.
2. Choose a version. The diff shows what changed in it.
3. Choose **Restore this version as a draft**. The draft holds the policy as it was in that version.
4. Review the draft and follow [the change flow](changes-and-deployment.md#the-change-flow).

To roll back the whole configuration instead, deploy an older version from
[Deployment](changes-and-deployment.md#rolling-back).

## Checking what devices received

After a deploy, Claude Desktop re-reads its settings within about 10 minutes. To confirm:

1. Open the policy and choose **Status**. **Desktop fetched config** and
   **Claude Code fetched settings** count the people whose apps fetched their settings, and
   **Behind newest version** counts those on an older app.
2. Choose **Never fetched** to see who hasn't. Common causes are a missing MDM file, or an app not
   pointed at this gateway. See [Is it working?](clients.md#checking-that-devices-use-the-gateway).

---
**Previous:** [Managing groups](groups.md) · **Next:** [Making and deploying changes](changes-and-deployment.md)
