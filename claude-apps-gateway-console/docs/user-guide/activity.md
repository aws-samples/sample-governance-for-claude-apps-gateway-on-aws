# Monitoring activity

These pages show what the gateway is doing and why a request or sign-in failed. They're read-only
and follow the time range.

Admin Center URLs: `/`, `/activity/health`, `/activity/logs`, `/access/sign-in`, `/access/network`

**Topics**
- [Overview](#overview)
- [Checking health](#checking-health)
- [Searching logs](#searching-logs)
- [Looking at edge requests](#looking-at-edge-requests)
- [Reviewing sign-ins](#reviewing-sign-ins)
- [Reviewing network access](#reviewing-network-access)

## Overview

**Overview** is the Admin Center's home page.

| Card | Shows |
|---|---|
| **Running config** | **Matches saved**, **Drift** or **Unverified**: whether the running image was built from the saved `gateway.yaml`, by comparing its config hash with the image tag. Details are on [Deployment](changes-and-deployment.md#reading-the-deployment-page). |
| **Gateway health** | **Healthy**, **Degraded** or **Down**, with running and desired tasks and load balancer targets |
| **Active users** | People with model requests in the range, out of everyone enrolled |
| **Model requests** | Requests in the range, with errors and requests blocked by a spend cap |

**Live request path** draws the path from Claude apps through the load balancer and the gateway to
Bedrock, sized by requests in the range, with requests per minute, median latency and recent errors.
Below it, a card per section links to its pages, **Recent activity** lists the newest denials,
blocks, sign-ins and deploys, and **Top spenders** ranks people by estimated spend.

## Checking health

**Health** has these panels:

| Panel | Shows |
|---|---|
| **Requests and errors** | Requests, error rate, failovers and tokens. Refreshes every minute. |
| **Service levels** | p95 latency against a 15-second target and error rate against 2%, and the error budget for 99.5%. These targets are display thresholds for the Admin Center only. Only 5xx responses use up the budget. |
| Probes | Each dependency the gateway needs, with its status, latency and uptime over 24 hours |
| **Responses by status** | Every `/v1/messages` response by HTTP status (see the table below) |
| **Upstream share** | Where model calls were routed, with failovers and refusals |
| **Latency band** | Median, p95 and the p50–p99 band. Latency includes generation time, so long agentic turns dominate p99. |
| **Tokens by model** | From client telemetry |
| **Requests by hour** | The last 7 days, whatever the range |
| **Capacity** | ECS memory, load balancer p95 and target 5xx, RDS CPU, connections and free storage |

What the response codes mean:

| Status | Meaning |
|---|---|
| 2xx | OK |
| 400 | Model not allowed by the person's policy |
| 401 | Token missing or expired |
| 403 | Blocked network or tool |
| 429 | Spend cap reached, or throttled |
| 5xx | Upstream failure |

## Searching logs

**Logs** shows every gateway audit event. Choose **Gateway events** or **Edge requests** at the top
to switch source.

**To find events**

1. Pick a time range. To zoom in, drag across the chart; the window shows as a chip you can clear.
2. Type in the search box. Plain words search the text. You can also use these filters:

   | Filter | Example | Finds |
   |---|---|---|
   | `level:` | `level:warn` | Refusals and responses of 400 or more |
   | `status:` | `status:429` | One HTTP status |
   | `user:` | `user:jane@example.com` | One person. A bare email address or user ID works too. Admin only. |
   | `rid:` | `rid:req_…` | One request ID |
   | `model:` | `model:claude-sonnet-5` | One model |
   | `evt:` | `evt:auth.denied` | One event type |
   | `ip:` | `ip:203.0.113.10` | One client IP address |

3. Or choose a quick filter: **Errors**, **Throttled or limited**, **Sign-in denied**,
   **Model not allowed**, and **Failovers** when there's more than one upstream.
4. Choose an event to open its details, including **Who is `<ip>`**: the network owner, address
   block, cloud provider, reverse DNS and abuse contact for its IP address.

The **Filters** pane on the left counts events by level, event, status, model, client IP and
upstream; choose a value to filter by it. **Hide filters** closes the pane.

<!-- -->
Who sent each event is for the admin only. A viewer sees the same events without the person, and a
`user:` search shows **Searching by person is for the admin only.** with everyone's events.

| Action | What it does |
|---|---|
| **Live tail** | Shows the last 15 minutes, up to 200 lines, refreshed every 5 seconds. The button becomes **Live · 5s**, with a pause control. |
| **Export N** | Downloads the matching events as `gateway-audit-<timestamp>.csv` |

> [!NOTE]
> The Admin Center loads up to 2,000 matching lines. If more match, it says so: narrow the range or the
> filters. Logs Insights bills per GB scanned, so shorter ranges are also cheaper.

The saved views in ⌘K, such as **Sign-in funnel** or **Denied access**, open **Logs** with these
filters set. See [Jumping to a page](console-basics.md#jumping-to-a-page-person-or-policy-k).

## Looking at edge requests

**Edge requests** shows every request the gateway's AWS WAF saw: client IP, country, tool (user
agent) and what the WAF did. It needs the gateway's WAF logging, and keeps 30 days.

- Search with `ip:`, `country:`, `tool:`, `rule:`, `action:` and `kind:`, for example
  `country:FR action:block`.
- Quick filters: **Outside traffic**, **Blocked**, **Would block**, **Unknown paths**,
  **Scanners and bots**, **Not signed in**.
- Choose a request for its details: headers (credentials redacted at the WAF), TLS fingerprint
  (JA4), and **Who is `<ip>`** with a link to the same IP's gateway events.
- **Export N** downloads `gateway-edge-<timestamp>.csv`.

## Reviewing sign-ins

**Sign-in** shows how people sign in and why sign-ins fail.

| Panel | Shows |
|---|---|
| **Sign-ins issued**, **Silent refreshes**, **Denied** | Counts for the range |
| **Denials over time** | Denied sign-ins by time |
| **Device flow** | The device-code steps Claude apps go through |
| **Sign-ins by reason and path** | Outcomes by reason and by path |
| **Identity** | Who may sign in: issuer, app client, email domains, allowed groups, groups claim, scopes, PKCE, callback. How the session is issued: the Claude app session lifetime, MFA, self sign-up, password length, refresh token. |

> [!NOTE]
> The **Claude app session** lifetime is also how long a suspended person's existing session can
> last when spend caps are off.

## Reviewing network access

**Network** shows who can reach the gateway, what stops them, and how the gateway reaches AWS.

**Request path** draws the hops: the internet, the WAF, the load balancer and TLS, the gateway's IP
allowlist and tasks, and the upstream. Choose a bar on the timeline to look at that time only.
Choose a hop for its details:

| Hop | Details |
|---|---|
| **Internet** | Requests by country and source IP, each linked to **Edge requests** |
| **WAF** | Each rule, its mode (**Block** or **Count**), how often it matched, and how many of your clients it matched |
| **Load balancer & TLS** | Listeners and the TLS certificate |
| **Gateway** | The IP allowlist and the tasks |
| Upstream | How the gateway reaches AWS |

Below it: **Requests by outcome**, **Traffic by Claude product**, **Top sources**,
**Top matched rules**, **Refused at the gateway**, and **Paths refused before sign-in**.

> [!NOTE]
> Changing a WAF rule's mode is a gateway stack deploy (`-c wafEnforce=true`), not an Admin Center change.

---
**Previous:** [Managing Claude apps](clients.md) · **Next:** [Platform pages](platform.md)
