# Create the Amazon Cognito user pool

The gateway signs developers in through an OpenID Connect (OIDC)
identity provider. Any OIDC provider works for the gateway alone, but the
[Admin Center](../../claude-apps-gateway-console/README.md) signs its admins in through the
same Amazon Cognito user pool and manages people in it, so a deployment with the Admin Center needs
Cognito. This page creates the three things you make before you deploy: the user pool, its
domain, and the gateway's app client. These are the settings this example was tested with.

**Topics**
- [Before you begin](#before-you-begin)
- [Step 1: Create the user pool](#step-1-create-the-user-pool)
- [Step 2: Create the domain](#step-2-create-the-domain)
- [Step 3: Create the gateway's app client](#step-3-create-the-gateways-app-client)
- [Step 4: Add the values to .env](#step-4-add-the-values-to-env)
- [What the settings do](#what-the-settings-do)
- [What the Admin Center adds when you deploy it](#what-the-admin-center-adds-when-you-deploy-it)
- [Delete the user pool](#delete-the-user-pool)

## Before you begin

- Choose the gateway hostname (`GATEWAY_HOSTNAME` in `cdk/.env`). The app client's callback URL
  is built from it, so it must be final before [Step 3](#step-3-create-the-gateways-app-client).
- Use the AWS Region you deploy the gateway into. The Admin Center expects the pool in the same
  account and Region as the gateway.
- Use a current AWS CLI v2. If the CLI rejects `--user-pool-tier`, update it.

```bash
export AWS_REGION=us-east-1                                # the gateway's Region
GATEWAY_HOSTNAME=claude-gateway.internal.example.com      # the same value as in cdk/.env
```

## Step 1: Create the user pool

**To create the user pool**

1. Run the following command. People sign in with their email address, and only an
   administrator can add them (there is no self sign-up).

   ```bash
   POOL_ID="$(aws cognito-idp create-user-pool \
     --pool-name claude-gateway-users \
     --username-attributes email \
     --auto-verified-attributes email \
     --admin-create-user-config AllowAdminCreateUserOnly=true \
     --policies 'PasswordPolicy={MinimumLength=12,RequireUppercase=true,RequireLowercase=true,RequireNumbers=true,RequireSymbols=false,TemporaryPasswordValidityDays=7}' \
     --user-pool-tier ESSENTIALS \
     --mfa-configuration OFF \
     --query UserPool.Id --output text)"
   echo "$POOL_ID"
   ```

2. Note the pool ID (for example, `us-east-1_EXAMPLE12`). You need it in Step 4.

> [!NOTE]
> This example was tested with multi-factor authentication (MFA) off. If your policy requires
> MFA, set `--mfa-configuration` accordingly; sign-in with MFA on hasn't been tested here.
> To protect the pool from an accidental delete, add `--deletion-protection ACTIVE`.

## Step 2: Create the domain

The domain hosts the sign-in pages that both the gateway and the Admin Center send people to.

**To create the domain**

1. Choose a prefix. Use lowercase letters, numbers, and hyphens, and don't use `aws`, `amazon`,
   or `cognito` in it. If the prefix is already taken, the command fails; choose another.

2. Run the following command.

   ```bash
   DOMAIN_PREFIX="claude-gateway-$(openssl rand -hex 3)"
   aws cognito-idp create-user-pool-domain --user-pool-id "$POOL_ID" --domain "$DOMAIN_PREFIX"
   ```

The sign-in pages are now at `https://<prefix>.auth.<region>.amazoncognito.com`. The Admin Center
finds this domain from the pool when you deploy it.

## Step 3: Create the gateway's app client

**To create the app client**

1. Run the following command. The callback URL must match the gateway's `public_url` exactly.

   ```bash
   CLIENT_ID="$(aws cognito-idp create-user-pool-client --user-pool-id "$POOL_ID" \
     --client-name claude-gateway \
     --generate-secret \
     --allowed-o-auth-flows code \
     --allowed-o-auth-scopes openid email profile \
     --allowed-o-auth-flows-user-pool-client \
     --callback-urls "https://${GATEWAY_HOSTNAME}/oauth/callback" \
     --supported-identity-providers COGNITO \
     --explicit-auth-flows ALLOW_REFRESH_TOKEN_AUTH \
     --refresh-token-validity 30 --token-validity-units RefreshToken=days \
     --enable-token-revocation \
     --prevent-user-existence-errors ENABLED \
     --query UserPoolClient.ClientId --output text)"
   echo "$CLIENT_ID"
   ```

2. Read the client secret. Keep it out of shell history and logs; it goes only into `cdk/.env`.

   ```bash
   aws cognito-idp describe-user-pool-client --user-pool-id "$POOL_ID" --client-id "$CLIENT_ID" \
     --query UserPoolClient.ClientSecret --output text
   ```

## Step 4: Add the values to .env

**To add the values**

1. In the gateway's `cdk/.env`, set the following.

   | Variable | Value |
   |---|---|
   | `OIDC_ISSUER` | `https://cognito-idp.<region>.amazonaws.com/<pool ID>` |
   | `OIDC_CLIENT_ID` | the client ID from Step 3 |
   | `OIDC_CLIENT_SECRET` | the client secret from Step 3 |
   | `ALLOWED_EMAIL_DOMAINS` | the email domains allowed to sign in, comma-separated |

2. In the Admin Center's `.env`, set `COGNITO_USER_POOL_ID` to the pool ID.

3. Restrict the file: `chmod 600 cdk/.env`.

When the issuer is a Cognito pool, `cdk/scripts/stamp-config.sh` adds two settings to the
gateway's `oidc` block for you: `scopes: [openid, email, profile]` (Cognito has no
`offline_access` scope, so the gateway's default scope list fails the first sign-in with
`invalid_scope`) and `groups_claim: cognito:groups` (Cognito puts group membership in that
claim). Without the second one, no group policy or group spend cap matches anyone.

## What the settings do

| Setting | Why |
|---|---|
| `--username-attributes email` | People sign in with their email address, which is also the identity the gateway and Admin Center show. |
| `AllowAdminCreateUserOnly=true` | No self sign-up. People join when the admin invites them (or you run `admin-create-user`). |
| `TemporaryPasswordValidityDays=7` | An invitation's temporary password works for 7 days. The Admin Center can resend it. |
| `--user-pool-tier ESSENTIALS` | [Managed login and its branding editor need the Essentials or Plus feature plan](https://docs.aws.amazon.com/cognito/latest/developerguide/migrate-classic-hosted-ui-to-managed-login.html). The Admin Center's branding script applies managed login styles. |
| `--generate-secret` | The gateway is a confidential client: it holds the secret and exchanges the authorization code server-side. |
| `--allowed-o-auth-scopes openid email profile` | The three scopes `stamp-config.sh` requests. Cognito rejects a request for any scope the client doesn't allow. |
| `--refresh-token-validity 30` (days) | Cognito returns a refresh token on every authorization code grant. The gateway's own session stays at `session.ttl_hours: 1`. |
| `--enable-token-revocation` | Lets a refresh token be revoked before it expires. |
| `--prevent-user-existence-errors ENABLED` | Sign-in errors don't reveal whether an email address has an account. |

## What the Admin Center adds when you deploy it

You don't create these. The Admin Center stack adds them to the same pool and leaves the gateway's
app client unchanged:

- its own app client, `<gatewayName>-console`, with callback `<console URL>/callback`
- the groups `console-admins` and `console-viewers`
- the admin (`CONSOLE_ADMIN_EMAIL`), invited by email
- a custom message function for invitation emails, attached by the Admin Center's branding step

For the Admin Center's own steps, see the [Admin Center README](../../claude-apps-gateway-console/README.md).

## Require an authenticator app (optional)

With `CONNECTIVITY=public` the gateway's sign-in is reachable from the internet, so a
stolen password alone signs someone in. `cdk/scripts/harden-cognito.sh` requires an authenticator app (TOTP) at
sign-in. It is a dry run by default; `--apply` changes only the pool's MFA setting
(`SetUserPoolMfaConfig`), and everyone sets up an app at their next sign-in. Sign-in with MFA on hasn't been tested
with this sample.

```bash
USER_POOL_ID="$POOL_ID" cdk/scripts/harden-cognito.sh            # shows what it would change
USER_POOL_ID="$POOL_ID" cdk/scripts/harden-cognito.sh --apply
```

## Delete the user pool

Deleting the pool deletes every user and app client in it. Delete the Admin Center first, then the
gateway, then the pool.

```bash
aws cognito-idp delete-user-pool-domain --user-pool-id "$POOL_ID" --domain "$DOMAIN_PREFIX"
aws cognito-idp delete-user-pool --user-pool-id "$POOL_ID"
```

If you turned on deletion protection, turn it off first with
`aws cognito-idp update-user-pool --user-pool-id "$POOL_ID" --deletion-protection INACTIVE`.
That call resets other pool settings you don't pass; check them afterwards.
