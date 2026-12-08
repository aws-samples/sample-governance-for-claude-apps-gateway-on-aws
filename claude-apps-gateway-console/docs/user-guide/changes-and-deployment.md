# Making and deploying changes

Policies, the model catalog and telemetry destinations are part of `gateway.yaml`. The gateway bakes
that file into its container image and reads it once when it starts, so every change goes through the
same five steps before people get it. This page explains those steps and the **Deployment** page,
where you follow and roll back deploys.

Admin Center URL: `/platform/deployment` · one version: `/platform/deployment?v=<versionId>`

**Topics**
- [Before you begin](#before-you-begin)
- [The change flow](#the-change-flow)
- [Working with drafts](#working-with-drafts)
- [Running the gateway check](#running-the-gateway-check)
- [Saving a version](#saving-a-version)
- [Building the image](#building-the-image)
- [Deploying a version](#deploying-a-version)
- [Rolling back](#rolling-back)
- [Deploying from a shell](#deploying-from-a-shell)
- [Reading the Deployment page](#reading-the-deployment-page)
- [Keeping the gateway repository in step](#keeping-the-gateway-repository-in-step)

## Before you begin

- Changing configuration needs the **admin** role and configuration editing on. With
  `CONSOLE_MANAGED_EDITING=true`, drafts and versions are kept in the Admin Center's config bucket and
  you build and deploy from the Admin Center (*managed editing*). On the local development server, the
  same flow writes files on that computer and you deploy from your shell (*local editing*).
- Deploying from the Admin Center needs a gateway stack with the `ImageTag` parameter (gateways
  deployed after 2026-10-17).
- **Build image** needs `GATEWAY_VERSION` set when the Admin Center was deployed.
- Viewers see each version's state and nothing to act on, for example "Not built yet. The Admin Center
  admin builds and deploys it."

## The change flow

Every draft shows a bar with five steps and marks the one to do next:

| Step | Managed editing | Local editing | What happens |
|---|---|---|---|
| 1 | **Edit** | **Edit** | You change settings in a draft. Nothing is live. |
| 2 | **Gateway check** | **Gateway check** | The Admin Center boots the real gateway on the exact new `gateway.yaml` and shows its verdict. Saving needs a pass. |
| 3 | **Save version** | **Publish locally** | The file becomes a new version (managed), or rewrites `gateway.yaml` and its template on this computer (local) |
| 4 | **Build image** | **Build image** (from your shell) | An image with this version baked in is built and pushed to the gateway's ECR repository |
| 5 | **Deploy** | **Deploy** (from your shell) | The gateway's tasks are replaced with the new image |

Until step 5, the gateway keeps running its current image and nobody notices the change.

## Working with drafts

A draft is your private copy of the change. It saves 0.7 seconds after you stop typing and when you
leave the editor. The bar shows **Saved · vN**, **Saving…**, **Unsaved changes** or **Not saved**.

**Two editors.** If someone else is editing the same draft, your page turns read-only and the bar
says who and when they were last active. To edit it yourself, choose **Take over editing**, then
**Take over**. Their page turns read-only and their next save is refused; what they already saved
stays in the draft.

**Someone saved first.** If someone saves a version after your draft started, the draft shows
"Someone published since this draft started." Choose **Update draft** to bring their changes in.
If you both changed the same settings, pick **Keep mine**, **Take published** or
**Combine both lists** for each one, then choose **Apply and update draft**. Saving stays off until
the draft is up to date.

**To discard a draft**

1. In the draft, choose **Discard draft**. Or, on **Policies**, choose **Discard** next to it.
2. Choose **Discard draft** to confirm. Nothing that is running changes.

## Running the gateway check

**To run the gateway check**

1. In the draft, choose **Review & publish** (**Review + create** for a new policy).
2. Review the panels: **What changes**, **Who moves policy**, **What clients receive** and the
   **gateway.yaml diff**.
3. Choose **Run gateway check**. The check boots the gateway version the Admin Center is pinned to on
   this exact file and takes some seconds.
4. Read the result:

   | Result | What to do |
   |---|---|
   | **Passed** | Go on to save |
   | **Gateway rejected this config** | Choose **Go to the setting →**, fix it, then **Run again** |
   | "The check didn't run." | Choose **Run again**. The message says why it didn't run. |

**Gateway warnings** don't block saving, but read them. **Gateway log** shows the gateway's own
output from the check.

> [!NOTE]
> The check proves the gateway accepts the file. It doesn't test sign-in, Bedrock access, or how
> Claude Desktop uses a setting.

## Saving a version

**To save a version**

1. After the check passes, choose **Save new version…** (managed) or **Publish locally…** (local).
2. Confirm with **Save new version** or **Publish locally**.

In managed editing the version is saved only if nobody saved another version since your draft
started. The card that follows links to **Open on Deployment →**, where you build and deploy it.

In local editing the Admin Center rewrites `gateway.yaml` and `gateway.yaml.template` on this computer,
with a backup of both, and shows the commands to deploy and to undo.

## Building the image

**To build the image**

1. On the saved-version card, or on **Deployment** with the version open on **Build & deploy**,
   choose **Build image**.
2. Follow the progress. You can leave the page; the build carries on. **View build log** shows its
   output.

The build checks the version with the gateway again, then pushes the image with the tag
`<gateway version>-<first 12 characters of the config's sha256>`. One build runs at a time.

### Rebuilding a version's image

A version that already has an image isn't built again by **Build image**: the tag comes from the config and the
gateway version the Admin Center is pinned to (`GATEWAY_VERSION`), so the image counts as built. When the image
itself should change for the same config, for example after the base image pins in the gateway's `Dockerfile` are
refreshed for a security fix, rebuild it.

An image built on another gateway version doesn't count: after the pin changes, **Build image** builds the
version on the new gateway version, and the version's earlier images stay listed under **Images of this version**.

**To rebuild an image**

1. Open the version on **Deployment**, on **Build & deploy**, and choose **Rebuild image…**.
2. Confirm. The build checks the config again and pushes the new image as
   `<gateway version>-r<N>-<first 12 characters of the config's sha256>` (r2, then r3, and so on). The image that
   runs is never overwritten.
3. If the version is running, the card says **A rebuild of this version is ready**. Choose **Deploy the rebuild…**
   to move the gateway onto the new image. Until then nothing changes.

To go back to an earlier image of the same version, for example the build before a rebuild, open
**Images of this version** on **Build & deploy** and choose **Deploy this image…** next to it. The list shows
every image of the version, the gateway version each one runs, which one runs now and which one **Deploy** uses.

Only admins can rebuild, and only with managed editing.

If the build fails, the message says which step failed and that nothing was pushed. If the gateway
rejected the config, fix it in a new draft: retrying builds the same file.

## Deploying a version

**To deploy a version**

1. When the image is built, choose **Deploy to the gateway…**.
2. Read the dialog, then choose **Deploy**.

What happens:

- The gateway's tasks are replaced one at a time with the new image, which takes about 5 minutes.
  Requests keep being answered during the rollout.
- If the new tasks don't become healthy, the deploy rolls back to the running image by itself.
- People get the new settings from then on. Claude Desktop re-reads them within about 10 minutes.

A banner on **Deployment** follows the deploy and stays for one hour after a failure. One deploy runs
at a time.

> [!NOTE]
> The Admin Center's deploy changes only the gateway stack's `ImageTag` parameter. CloudFormation rolls
> the service and rolls back if the new tasks don't settle.

## Rolling back

To go back to an earlier configuration, deploy an older version.

**To roll back**

1. On **Deployment**, choose the older version in **Versions**. It shows **older than running**.
2. If it says it isn't built, choose **Build image** first: building is the first step of rolling back
   to it.
3. Choose **Deploy this older version…**, then **Deploy**. Its settings replace the newer ones.

To roll back one policy and keep the rest of the configuration, use
[Restoring an earlier version of a policy](policies.md#restoring-an-earlier-version-of-a-policy).

## Deploying from a shell

When the Admin Center can't deploy, or you prefer to, open a version that isn't running and expand
**Deploy from a shell instead**. It shows the same change as **Deploy**, for any shell with AWS
credentials for the account:

```bash
aws cloudformation update-stack --region <region> --stack-name <gateway stack> --use-previous-template \
  --capabilities CAPABILITY_IAM CAPABILITY_NAMED_IAM CAPABILITY_AUTO_EXPAND \
  --parameters ParameterKey=ImageTag,ParameterValue=<tag> ParameterKey=BootstrapVersion,UsePreviousValue=true
aws cloudformation wait stack-update-complete --region <region> --stack-name <gateway stack>
```

## Reading the Deployment page

**Cards**

| Card | Shows |
|---|---|
| **Running version** | The running image tag, when it was deployed and its task definition revision. **Image →** shows the image, its push time and scan result. |
| **Saved config** | Whether saved versions are ahead of the running one (**N versions ahead**), or **Matches running**. **Build →** or **Deploy →** opens the next version to act on. |
| **Tasks** | Running and desired tasks, and the rollout state. **Events →** shows the ECS service's own messages. |
| **Database** | The RDS instance's status, engine, backups and Multi-AZ. **Details →** shows more. |

**Versions.** Every saved `gateway.yaml`, newest first. Chips mark **Running**,
**Saved · not built** and **Built · not deployed**. Each row's grey line summarizes it: when it was
saved, deployed or uploaded, its title, models, policies, whether caps are on, and the gateway's IP
allowlist. Choose **Compare…** to diff any two versions.

**A version's tabs**

| Tab | Shows |
|---|---|
| **Build & deploy** | The next step for this version, its progress and its log |
| **Changes** | What changed from the previous version: a summary (for example a model added, or caps turned off) and a diff |
| **Details** | Version ID, sha256, image tag, uploaded, built and deployed times, task definitions, size, upstreams, models |
| **gateway.yaml** | The file, with secrets redacted |

**Banners**

| Banner | Meaning | What to do |
|---|---|---|
| "The running image … was deployed outside the Admin Center." | Its config isn't any saved version, so the history can't show what it changed | Choose **Import its config as a saved version**, when it's offered |
| "Config history needs CONFIG_S3_URI…" | The Admin Center was deployed without a config bucket | Redeploy the Admin Center with `CONFIG_S3_URI` |

## Keeping the gateway repository in step

A version saved in the Admin Center lives in the config bucket. The gateway repository's
`gateway.yaml.template` doesn't have it until you pull it. After saving, the Admin Center shows these
commands under **Keep the laptop copy in step**:

```bash
# from the Admin Center folder
npm --prefix api run pull-config -- --apply
```

The gateway's own deploy refuses to build from a template that's behind a version saved in the
Admin Center, so you can't roll the change back by accident.

---
**Previous:** [Managing policies](policies.md) · **Next:** [Managing models](models.md)
