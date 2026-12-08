# Managing groups

Groups are Cognito groups in the gateway's pool. A group does two things: a [policy](policies.md)
can match it, so its members get that policy's models and settings, and a
[spend cap](spend-limits.md) can apply to each of its members.

Admin Center URL: `/access/groups` · one group open: `/access/groups?group=<name>`

**Topics**
- [Before you begin](#before-you-begin)
- [Viewing groups](#viewing-groups)
- [Creating a group](#creating-a-group)
- [Adding and removing members](#adding-and-removing-members)
- [Setting a group's spend cap](#setting-a-groups-spend-cap)
- [Deleting a group](#deleting-a-group)

## Before you begin

- Changing groups needs the **admin** role and people management on. Otherwise the page shows
  **View only**.
- The Admin Center's own groups, `console-admins` and `console-viewers`, control Admin Center access. They
  never appear here; manage Admin Center access on [People](people.md#giving-admin-center-access).
- Group changes are live in Cognito at once. Members feel them at their next gateway session.

> [!IMPORTANT]
> Group policies need the gateway to read group membership from the sign-in token. With Cognito
> that's `oidc.groups_claim: cognito:groups` in `gateway.yaml`, which the gateway's
> `stamp-config.sh` sets for a Cognito issuer. If it isn't set, a note at the top of **Groups** says
> so, the **Sign-in** page shows a **Setup** badge, and no group policy matches anyone. See
> [Group policies match nobody](troubleshooting.md#group-policies-match-nobody).

If your groups come from another identity provider, the page says so and lists the groups that
policies and caps name, read-only. Manage their members in that provider. Caps stay editable.

## Viewing groups

The **Groups** table has these columns:

| Column | Shows |
|---|---|
| **Group** | The group name |
| **Members** | How many people are in it |
| **Selects policy** | The policy its members get, **shadowed** when an earlier policy catches them first, or **none** |
| **Monthly cap** | The cap for each member, **none**, or **unknown** when caps can't be read |

Choose a group to open its panel:

- **Members**: each person and their state. **Add people** adds members; **✕** removes one.
- **Policy**: which policy members get, and how many of them match an earlier policy first.
  When the group's policy never applies because an earlier one wins, the panel says so with
  **Change order →**.
- **Spend cap for each member**: the cap, with **Change**. It's per member, not shared, and a
  member's own cap beats the group's.

## Creating a group

**To create a group**

1. On **Groups**, choose **Create group**.
2. For **Name**, enter the group name, for example `nurses-pilot`. Names are exact and
   case-sensitive, up to 128 characters, with no spaces. Lowercase with dashes is recommended.
3. (Optional) Enter a **Description**.
4. (Optional) Under **Add people now**, pick up to 200 people.
5. Under **Then**, choose what to do next:
   - **Create a group policy for it**: opens a policy draft that matches the group, placed above the
     base. This option appears only when configuration editing is on, and it's selected by default.
   - **Set a spend cap for each member**: opens [Set a cap](spend-limits.md#setting-a-cap) for the
     group.
6. Choose **Create group**.

> [!WARNING]
> Cognito can't rename a group. To change a name, create a new group, move the members, and update
> the policies and caps that name the old one.

The name can't be `console-admins` or `console-viewers`, or the name of an existing group.

## Adding and removing members

**To add people to a group**

1. Open the group's panel and choose **Add people**. Or select people on **People** and choose
   **Add to group…**.
2. Pick the people. Each row shows the policy the person moves from and to, and any change to their
   cap. Current members are shown as **already a member**.
3. Choose **Add N people**.

Suspended people can be added; it takes effect if they're restored. If some additions fail,
choose **Retry failed**.

**To remove someone from a group**

1. In the group's panel, choose **✕** next to the person. Or, on the person's page, choose **×** on
   the group's badge.
2. The sheet says which policy they move to at their next session and how their monthly cap
   changes. Choose **Remove**.

## Setting a group's spend cap

In the group's panel, under **Spend cap for each member**, choose **Change**. The cap applies to each
member separately. For how group caps combine with personal and organization caps, see
[How caps apply](spend-limits.md#how-caps-apply).

## Deleting a group

**To delete a group**

1. Open the group's panel and choose **Delete group**.
2. Review the impact:
   - **Who moves**: each member's policy now and after (grouped by change when there are more than
     10 members).
   - Policies that will match nobody. They keep naming the group, and the policy list flags them.
   - The group's caps, which are deleted with it.
3. Type the group name exactly, then choose **Delete group**.

> [!WARNING]
> Deleting a group is immediate in Cognito and can't be undone. Recreating it later starts empty. If
> the Admin Center can't read the group's caps, it says so and doesn't remove them: check
> [Spend limits](spend-limits.md) afterwards.

---
**Previous:** [Managing people](people.md) · **Next:** [Managing policies](policies.md)
