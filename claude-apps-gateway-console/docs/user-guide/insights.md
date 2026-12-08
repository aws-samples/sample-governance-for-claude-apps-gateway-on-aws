# Turning on insights

<!-- -->
**Platform › Insights** collects in one place the settings that decide what the Admin Center can show
about how people use Claude. Each one is a setting the Claude apps gateway or the Claude apps already
support. The Admin Center turns them on and off, stores what they send, and shows it. Nothing else is
collected.

Admin Center URL: `/platform/insights`

**Topics**

- [Before you begin](#before-you-begin)
- [The settings](#the-settings)
- [Turning a setting on or off](#turning-a-setting-on-or-off)
- [What each state means](#what-each-state-means)
- [What's arriving](#whats-arriving)
- [Where insights appear](#where-insights-appear)
- [Privacy](#privacy)

## Before you begin

- **Storage:** the gateway stack must have the client-events pipeline. Deploy the gateway stack once
  with the version that adds it. Until then, the page says **Client events can't be stored yet**, and
  every switch stays off.
- **Who can change settings:** only the admin, and only with configuration editing on
  (`CONSOLE_MANAGED_EDITING=true`). Viewers see every setting and its state, but can't change them.
- **How changes ship:** a change is a config change. It goes through the same check, save, build and
  deploy as any other ([Making and deploying changes](changes-and-deployment.md)).

## The settings

| Setting | Native key | What it shows |
|---|---|---|
| **Request events** | `telemetry.forward_to[].logs: true` on the collector destination | One event per model request and tool call from Claude Code, the Agent SDK, Desktop's Code tab and Cowork: sessions, tools used, time to first token |
| **Client name and version** | `OTEL_METRICS_INCLUDE_ENTRYPOINT` and `OTEL_METRICS_INCLUDE_VERSION` in the Everyone policy's `env` | Which app sent each request (terminal, VS Code, Agent SDK, Desktop's Code tab, Cowork) and its version |
| **Repository names** | `OTEL_METRICS_INCLUDE_REPOSITORY` in the Everyone policy's `env` | Which repository each Claude Code session works in |
| **Claude Desktop app events** | `otlpDesktopLogLevel` in the Everyone policy's `desktop` block | Claude Desktop's own records at the chosen level: errors by default, and at **Info** also skill scans, data imports and security-software installs in Cowork's VM. Needs **Request events** on |
| **Content capture** | `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_TOOL_DETAILS`, `OTEL_LOG_RAW_API_BODIES` | Kept off. Turning on **Request events** sets all four to `0` for everyone. **Lock off now** does the same on its own |

Choose **What leaves devices, and the config keys** under a setting to see exactly what it sends and
when clients pick it up.

The client settings go in the **Everyone (base)** policy, which group policies inherit. If a group
policy sets one of the same keys differently, the setting says so: that group's people don't get the
Everyone value.

## Turning a setting on or off

1. Open **Platform › Insights**.
2. Turn the switches on or off, or pick a level for **Claude Desktop app events**. Each changed
   setting shows **Changed · not saved**, and a bar at the bottom counts the changes.
3. Choose **Review & save**. The review shows the change to `gateway.yaml` and to what each client
   receives, and the gateway check runs on the new file.
4. Save the version, then build and deploy it, as for any change.

After the deploy:
- Claude Code picks up the change at its next settings check (within an hour) or when it restarts.
- Claude Desktop picks it up within 10 minutes.
- Claude Code users may see the managed-settings approval prompt once, because the settings the
  gateway pushes to them change.

To discard staged changes before saving, choose **Discard**.

## What each state means

| State | Meaning | What to do |
|---|---|---|
| **Off** | Not in the config the gateway runs | Turn it on |
| **Saved · not deployed** | On in the saved config; the running gateway doesn't have it yet | Build and deploy the saved version on **Deployment** |
| **On · waiting for clients** | Running, but nothing has arrived in the last 24 hours | Wait for clients to pick it up. People who use only scripts or Desktop's chat send no events |
| **Collecting** | Running, and data is arriving | — |
| **Turning off · deploy pending** | Off in the saved config; the running gateway still has it on | Build and deploy the saved version |

## What's arriving

Below the settings, the page shows everyone's client events for the selected time range, as totals:

- **By client:** model requests per app and version, the number of people, and the time to first
  token (median, with the 95th percentile on hover).
- **Tools used:** tool calls, how many failed, how long they took, and how many were refused.
- **Client-side errors:** the errors Claude Code reported, by message and status.

Each list shows its top rows first. Choose **Show all** to see the rest, or type in **Filter** to find
a client or tool.

The figures at the top count the last 24 hours:
- the events received;
- the people sending them;
- the share of model requests that carry a client name.

## Where insights appear

| Where | What | Needs |
|---|---|---|
| A person's **Activity** | The app, version and time to first token on each request | **Request events**, **Client name and version** |
| A person's **Sessions & tools** | Their sessions (start, length, client, prompts, requests, tools, errors, tokens, cost), tools used, and errors | **Request events** |
| A person's **Performance** | Speed by client: time to first token and duration | **Request events** |
| **Platform › Insights** | Everyone's totals by client, tool and error | **Request events** |

Anything that can't show yet says which setting it needs and what state that setting is in. The admin
gets a link to the switch, and viewers are told the admin can turn it on. A person's sessions, tools
and requests are for the admin only ([What viewers don't see](people.md#what-viewers-dont-see)).

## Privacy

- **What's stored:** events go only to the gateway's own collector, then to a CloudWatch log group
  (`/<gateway>/client-events`) kept 90 days, which only the Admin Center reads. Nothing goes to
  Anthropic.
- **Content stays on devices:** prompt and response text, commands, file paths and tool inputs don't
  leave people's devices, because the content switches are set to `0` for everyone.
- **A second guard:** if a client sends content anyway, the collector removes it before storing. It
  also keeps only the five event types the Admin Center reads.
- **If a policy turns capture on:** the page warns that the text still leaves devices, even though it
  isn't stored.

---

**Previous:** [Platform pages](platform.md) · **Next:** [Admin Center page reference](page-reference.md)
