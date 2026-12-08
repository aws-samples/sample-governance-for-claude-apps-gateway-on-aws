# Admin Center page reference

Every Admin Center page has its own URL. Links between pages keep the time range (`?range=`) and nothing
else. Unknown paths open **Overview**.

**Topics**
- [Pages](#pages)
- [Query parameters](#query-parameters)
- [Links inside a page](#links-inside-a-page)
- [Old URLs that redirect](#old-urls-that-redirect)

## Pages

| URL | Page | Section | Time range | Guide topic |
|---|---|---|---|---|
| `/` | **Overview** | — | Yes | [Overview](activity.md#overview) |
| `/activity/health` | **Health** | Activity | Yes | [Checking health](activity.md#checking-health) |
| `/activity/logs` | **Logs** | Activity | Yes | [Searching logs](activity.md#searching-logs) |
| `/access/people` | **People** | Access | Yes | [Managing people](people.md) |
| `/access/people/<sub>` | A person | Access | Yes | [Viewing a person](people.md#viewing-a-person) |
| `/access/groups` | **Groups** | Access | No | [Managing groups](groups.md) |
| `/access/policies` | **Policies** | Access | No | [Managing policies](policies.md) |
| `/access/policies/<index>` | A policy | Access | No | [Viewing a policy](policies.md#viewing-a-policy) |
| `/access/policies/drafts/<id>` | A draft (policy, order, deletion or catalog) | Access | No | [Working with drafts](changes-and-deployment.md#working-with-drafts) |
| `/access/sign-in` | **Sign-in** | Access | Yes | [Reviewing sign-ins](activity.md#reviewing-sign-ins) |
| `/access/network` | **Network** | Access | Yes | [Reviewing network access](activity.md#reviewing-network-access) |
| `/clients/apps` | **Apps & versions** | Clients | Yes | [Tracking apps and versions](clients.md#tracking-apps-and-versions) |
| `/clients/rollout` | **Rollout** | Clients | Yes | [Pushing settings to devices](clients.md#pushing-settings-to-devices) |
| `/clients/telemetry` | **Telemetry** | Clients | Yes | [Checking telemetry](clients.md#checking-telemetry) |
| `/clients/telemetry/drafts/<id>` | A telemetry draft | Clients | No | [Changing telemetry destinations](clients.md#changing-telemetry-destinations) |
| `/spend/models` | **Models** | Models & spend | Yes | [Managing models](models.md) |
| `/spend/models/<id>` | A model | Models & spend | Yes | [Viewing one model](models.md#viewing-one-model) |
| `/spend/usage` | **Usage** | Models & spend | Yes | [Viewing usage](usage-and-cost.md#viewing-usage) |
| `/spend/limits` | **Spend limits** | Models & spend | No (own period control) | [Setting spend limits](spend-limits.md) |
| `/spend/requests` | **Cap requests** (with spend cap requests on) | Models & spend | No | [Deciding a request](spend-requests.md#deciding-a-request) |
| `/spend/requests/<id>` | A request | Models & spend | No | [Deciding a request](spend-requests.md#deciding-a-request) |
| `/my/spend` | **My spend**: your own cap, spend and requests (the only page for people without Admin Center access) | — | No | [My spend](spend-requests.md#my-spend-what-people-see-and-ask-for) |
| `/spend/cost` | **Cost & invoice** | Models & spend | Yes | [Viewing cost and the invoice](usage-and-cost.md#viewing-cost-and-the-invoice) |
| `/platform/deployment` | **Deployment** | Platform | No | [Reading the Deployment page](changes-and-deployment.md#reading-the-deployment-page) |
| `/platform/security` | **Security** | Platform | Yes | [Reviewing security](platform.md#reviewing-security) |
| `/platform/admin-api` | **Admin API** | Platform | No | [Reviewing the admin API](platform.md#reviewing-the-admin-api) |
| `/platform/config` | **Configuration** | Platform | No | [Reviewing the configuration](platform.md#reviewing-the-configuration) |
| `/platform/insights` | **Insights**; `#events`, `#clientNames`, `#repositories`, `#desktopEvents`, `#content` open one setting | Platform | Yes | [Turning on insights](insights.md) |
| `/connect` | Setup page (public, no sign-in) | — | No | [The setup page](clients.md#the-setup-page) |
| `/callback` | Sign-in return | — | — | Used by sign-in; not a page |

## Query parameters

**Every page**

| Parameter | Values | Effect |
|---|---|---|
| `range` | `1h`, `6h`, `24h` (default), `7d`, `30d` | The time range, on pages that have one |
| `theme` | `light`, `dark` | Opens the Admin Center in that theme once |
| `density` | `compact`, `comfortable` | Opens the Admin Center with that table density once |

**People** (`/access/people`)

| Parameter | Values |
|---|---|
| `filter` | `active`, `cap`, `never`, `outdated`, `console`, `suspended`, `former` |
| `group` | A group name |
| `sort` | A column ID; prefix `-` for descending |
| `page` | A page number |
| `q` | Search text |

**Groups** (`/access/groups`): `group=<name>` opens that group's panel.

**Logs, gateway events** (`/activity/logs`)

| Parameter | Values |
|---|---|
| `evt` | One or more event types, comma-separated, for example `auth.denied,access.denied` |
| `user` | An email address or user ID (admin only; ignored for a viewer) |
| `ip` | A client IP address |
| `status` | `error`, `ok`, or an HTTP status code |
| `model` | A model ID |
| `q` | Free text |
| `request_id` | A request ID |
| `level` | `info` or `warn` |
| `failover` | `1` for failovers only |
| `from`, `to` | An ISO 8601 time window |

**Logs, edge requests** (`/activity/logs?source=edge`): `action`, `rule`, `country`, `ip`, `tool`,
`kind`, `signed=0` (not signed in), `q`, `from`, `to`.

**Apps & versions** (`/clients/apps`): `show` = `upgrade`, `settings`, `never` or `suspended`;
`version=<service>:<version>`.

**Models** (`/spend/models`): `q`, `show` = `notCallable`, `nowhere` or `idle`, and `model=<id>` to open
a model's panel.

**Usage** (`/spend/usage`): `rank` = `cost` (default), `tokens`, `sessions` or `requests`; `top` (default 10).

**Spend limits** (`/spend/limits`)

| Parameter | Values |
|---|---|
| `period` | `daily`, `weekly` (monthly is the default) |
| `show` | `capped`, `near`, `none`, `suspended` |
| `sort` | `spend_desc` (default), `spend_asc`, `used_desc`, `used_asc`, `cap_desc`, `cap_asc`, `name_asc`, `name_desc` |
| `q` | Search text |
| `caps` | `all` opens **All caps** |
| `history` | A person or group opens **Cap history** for them |
| `settings` | `1` opens **Cap settings** |

**Deployment** (`/platform/deployment`): `v=<versionId>` opens a version; `tab` = `build`, `changes`,
`details` or `yaml`; `cmp=1` with `a` and `b` compares two versions.

## Links inside a page

| Page | Anchors |
|---|---|
| A person | `#overview`, `#activity`, `#usage`, `#devices`, `#policy` |
| A policy | Tabs: `#status`, `#clients`, `#history`. Settings sections: `#access`, `#tools`, `#connectors`, `#runtime`, `#desktop`, `#telemetry`. |
| A draft | `#basics`, the six section anchors, `#assignment`, `#review`; `#order` for a reorder, `#delete` for a deletion |
| **Configuration** | `#sections`, `#yaml`, `#console` |
| **Usage** | `#top-people` |

## Old URLs that redirect

Links saved from earlier Admin Center versions still work. Query parameters are kept.

| Old URL | Opens |
|---|---|
| `/monitoring` | `/activity/health` |
| `/logs` | `/activity/logs` |
| `/security` | `/platform/security` |
| `/usage` | `/spend/usage` |
| `/quotas` | `/spend/limits` |
| `/cost` | `/spend/cost` |
| `/deployment` | `/platform/deployment` |
| `/telemetry` | `/clients/telemetry` |
| `/admin-api` | `/platform/admin-api` |
| `/client-rollout` | `/clients/apps` |
| `/users`, `/users?sub=<sub>` | `/access/people`, `/access/people/<sub>` |
| `/policies`, `/policies?policy=<n>&tab=<tab>` | `/access/policies`, `/access/policies/<n>#<tab>` |
| `/signin`, `/signin?tab=network` | `/access/sign-in`, `/access/network` |
| `/desktop`, `/desktop?policy=<n>` | `/clients/apps`, `/access/policies/<n>#desktop` |
| `/models?model=<id>` | `/spend/models/<id>` |
| `/settings?tab=history` | `/platform/deployment` |
| `/settings?tab=yaml`, `console`, `gateway` | `/platform/config#yaml`, `#console`, `#sections` |

---
**Previous:** [Turning on insights](insights.md) · **Next:** [Troubleshooting](troubleshooting.md)
