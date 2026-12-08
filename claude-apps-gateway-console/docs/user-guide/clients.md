# Managing Claude apps

The **Clients** pages cover the Claude apps people use with the gateway: which apps and versions are
in use, the device files that point the apps at the gateway, and the telemetry the apps send.

Admin Center URLs: `/clients/apps`, `/clients/rollout`, `/clients/telemetry`, and the public `/connect`

**Topics**
- [Tracking apps and versions](#tracking-apps-and-versions)
- [Pushing settings to devices](#pushing-settings-to-devices)
- [Checking that devices use the gateway](#checking-that-devices-use-the-gateway)
- [Checking telemetry](#checking-telemetry)
- [Changing telemetry destinations](#changing-telemetry-destinations)
- [The setup page](#the-setup-page)

## Tracking apps and versions

**Apps & versions** follows the time range and is read-only.

| Card | Shows |
|---|---|
| **Claude Desktop** | People using Chat and Cowork, the versions in use, settings fetches and denied fetches, and how many policies give Claude Desktop settings |
| **Claude Code** | People on the command line and inside Cowork, settings fetches and versions. With nobody on the CLI, it notes that the CLI needs a private gateway address. |
| **Who's connected** | Of everyone in the directory: who reports app versions, who fetched settings without telemetry, who signed in with no app activity, and who was invited and never signed in |

**Versions in use** lists each app version with the people on it now, people seen on it earlier,
sessions and last seen. Choose a version to filter **People** below to it.

**People** has one row per person and app. Use the filters to find work:

| Filter | Who it shows |
|---|---|
| **Needs upgrade** | People on an older version than the newest one seen across your users. This is a comparison between your users, not an official latest-version check. |
| **Not getting settings** | Signed in, not suspended, on a policy that serves Claude Desktop, with no settings fetch in the range |
| **Never signed in** | Invited but never signed in |
| **Suspended** | Suspended people |

**Export CSV** downloads the visible rows as `gateway-apps-<filter>-<timestamp>.csv`.

> [!NOTE]
> App versions come only from app telemetry. People who don't export it are counted from their
> settings fetches instead.

## Pushing settings to devices

**Rollout** shows the files your device management tool (for example Jamf or Intune) puts on each
computer so that Claude apps use the gateway.

**To get the files for a platform**

1. On **Rollout**, under **Files to push**, choose **macOS**, **Windows** or **Linux / WSL**. The
   Admin Center preselects your own platform.
2. For Claude Code, copy **managed-settings.json**. It points `/login` at the gateway. Install it at:

   | Platform | Path |
   |---|---|
   | macOS | `/Library/Application Support/ClaudeCode/managed-settings.json`, or the `com.anthropic.claudecode` managed preferences domain |
   | Windows | `C:\Program Files\ClaudeCode\managed-settings.json`, or Group Policy through the HKLM registry |
   | Linux | `/etc/claude-code/managed-settings.json` |

3. For Claude Desktop, choose **Download .mobileconfig** (a configuration profile for macOS),
   **Download .reg** (a registry policy for Windows) or **Download .json** (Linux,
   `/etc/claude-desktop/managed-settings.json`). These hold only the gateway's `bootstrapUrl` and are
   the same files people get from [the setup page](#the-setup-page).

> [!IMPORTANT]
> Only the highest-priority admin source counts on a device: a configuration profile or registry
> policy outranks the file, and the `cli` block of the gateway's policy outranks both. Check
> **Before you push** first:
> the gateway URL, how many policies have a `desktop:` block (without one, Claude Desktop gets a 404),
> and whether the base policy sets `parentSettingsBehavior`.

Settings changes reach devices on the next gateway deploy. Devices re-fetch about every 10 minutes.

## Checking that devices use the gateway

**Is it working?** on **Rollout** counts, for the time range:

| Figure | Meaning |
|---|---|
| **People fetching settings** | Of the people signed in, how many devices fetched their settings |
| **Signed in, not fetching** | The profile is missing, or the app isn't pointed at this gateway |
| **Fetches denied** | Settings requests the gateway refused |

Choose **Apps & versions →** next to the people not fetching to list them.

## Checking telemetry

**Telemetry** shows whether Claude apps' metrics are arriving, where the gateway sends them, and
what they contain.

| Card or panel | Shows |
|---|---|
| **Collector** | Whether the OpenTelemetry collector that runs in the gateway's task, and relays metrics to CloudWatch, is running |
| **People reporting** | How many people signed in are sending metrics |
| **Metrics in range** | Sessions in the range, with tokens and USD estimates |
| **Destinations** | Each URL the gateway relays telemetry to (`telemetry.forward_to`) and which signals go there: metrics, logs, traces |
| **What's in it** | The metrics the Admin Center reads: `claude_code.token.usage`, `claude_code.cost.usage` (the client's list price, not the invoice) and `claude_code.session.count` |

> [!NOTE]
> Prompts are never in telemetry, and the gateway keeps none. Logs and traces can carry commands,
> file paths and tool inputs, so send them only to destinations allowed to hold them.

## Changing telemetry destinations

**To change where telemetry goes**

1. On **Telemetry**, choose **Edit**. If you already have a draft, choose **Continue draft**.
2. Under **Destinations**, change a URL or the signals it gets, choose **Remove**, or choose
   **Add destination**. Use HTTPS for anything outside the gateway's task.
3. (Optional) Under **Resource attributes**, choose **Add attribute** to add a name and value to
   every relayed metric, for example a team or environment tag your collector routes or bills by.
   The Admin Center's own attributes (user email, groups and subject) are always present.
4. Follow [the change flow](changes-and-deployment.md#the-change-flow). The gateway picks the change
   up on its next deploy.

If `telemetry.forward_to` is empty, Claude apps keep their metrics local and the **Usage** pages
stay empty.

The editor changes only each destination's URL and signals. Other keys a destination has in `gateway.yaml`,
such as `headers` for a backend's API key, are kept as written when you publish, including when you change the
URL's path. They never move to another host: if a draft removes a destination, or changes its URL to another
host, the draft warns that those keys are dropped. Add them to `gateway.yaml` for the new destination if it
needs them.

## The setup page

The setup page, `<console URL>/connect`, is public: anyone with the link can open it, without signing
in. It carries only the gateway's bootstrap URL. The invitation email links to it.

It walks a person through setting up Claude Desktop, once per computer:

| macOS | Windows |
|---|---|
| 1. Install Claude Desktop | 1. Install Claude Desktop |
| 2. Download the gateway profile | 2. Download the settings file |
| 3. Open the profile | 3. Add it to Windows (needs administrator rights) |
| 4. Install it in **System Settings**, **Privacy & Security**, **Profiles** | 4. Restart Claude Desktop and sign in |
| 5. Restart Claude Desktop and sign in | |

At sign-in, people use their work email and the temporary password from the invitation, then choose
their own password. Linux users expand **Using Linux?** for a terminal command that writes
`/etc/claude-desktop/managed-settings.json`.

Share the link from **People**, **How people connect**, or from **Rollout**, **Before you push**.

---
**Previous:** [Viewing usage and cost](usage-and-cost.md) · **Next:** [Monitoring activity](activity.md)
