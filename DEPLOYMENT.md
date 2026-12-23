# SuriRent deployment on Coolify

This repository includes a Docker Compose stack for Coolify with five services:

- `web`: the React single-page app, served by Nginx and proxying `/api` requests to the API.
- `app`: the FastAPI backend.
- `database`: MongoDB 7 as a single-node replica set with persistent storage.
- `mongo-keyfile-init`: generates an internal key in a protected persistent volume on first initialization.
- `mongo-replica-init`: initializes a fresh, empty application database as a replica set.

## Deploy

1. Create a Docker Compose resource in Coolify for this repository and select `docker-compose.yml`.
2. Set the required environment variables from `.env.example` in the resource's environment settings. Generate unique secrets; for example, use `openssl rand -hex 32` for `JWT_SECRET`, `PDF_AES_PASSWORD`, and `MONGO_ROOT_PASSWORD`. Use hexadecimal characters for the MongoDB password so it is safe in the connection URI. Keep MongoDB credentials, the persistent `mongo_keyfile` volume, and encryption secrets stable for this database.
3. Configure both public domains on the Coolify `web` service using container port `80`: the marketing hostname (for example, `https://example.com`) and the app hostname (for example, `https://app.example.com`). Do not assign a public domain to the internal `app` API service.
4. Set `APP_PUBLIC_URL` and `APP_PUBLIC_HOST` to the app domain, `CORS_ORIGINS` to both origins separated by a comma, `REACT_APP_MARKETING_HOST` to the marketing hostname without a scheme, and `REACT_APP_APP_URL` to the full app URL. Leave `REACT_APP_BACKEND_URL` empty so each domain uses the same-origin `/api` proxy.
5. Coolify supplies HTTPS and routes both hostnames to Nginx on `web`; Nginx serves the frontend and forwards API and WebSocket traffic internally to `app`.
6. For a new, empty database, deploy. The initializer configures the one-member `rs0` replica set before the backend starts. MongoDB data is stored in the `mongo_data` volume and survives container replacement.

Do not deploy this Compose change against an existing standalone production database. Before MongoDB starts, the keyfile initializer refuses a non-empty data volume without this setup's initialization marker; the backend stays stopped until a separately backed-up and rehearsed migration is completed.

The API starts with one worker because background jobs and PIN throttling are process-local. The admin account's password is synchronized from `ADMIN_PASSWORD` at each startup; keep that value as the source of truth. The superadmin is created once from `SUPERADMIN_EMAIL` / `SUPERADMIN_PASSWORD`. Set the optional `SUPERADMIN_PIN` in Coolify to bootstrap a four-digit PIN when creating the superadmin or when its database record has no PIN hash. The value is hashed before storage and does not overwrite an existing PIN; remove it from Coolify after the first successful startup. If the database already has a PIN hash, changing this variable will not reset it. If you are reusing an existing database with the old seeded superadmin, change its password before exposing the deployment.

Optional third-party integrations (AI, Stripe, push notifications, SMTP) are disabled or unused until configured. Their corresponding variables are present as empty placeholders in `.env.example`; configure only the integrations you use.

For a controlled POS connector registration and connection test, set
`ENABLE_POS_LIVE_CONNECTOR=1` and `POS_LIVE_CONNECTOR_COMPANY_ID` to the exact
ID of the single permitted company in the intended environment. For the
documented Coolify proxy chain, also set `POS_TRUSTED_COOLIFY_PROXY=1` and
`APP_PUBLIC_URL` to the exact public HTTPS origin before redeploying. This
setting trusts only requests passing through the Compose `web` service and the
`coolify-proxy` container, and only for that origin; DNS failures fail closed.
It requires the Coolify edge proxy to discard client-supplied forwarding
headers. The connector is disabled by default; enabling it does not enable
kiosk payment dispatch. Use an installer configured for the same environment.
Enable `ENABLE_POS_LIVE_UNVERIFIED_REPORT=1` only when terminal reports are
intentionally accepted. A reported invoice success is not payment evidence and
never marks an invoice paid automatically. For a coordinated invoice, the
backend atomically releases its reservation and creates a linked PIN payment
with `pending_approval`; an authorized administrator must independently verify
the terminal receipt and provider record before approving it. If the result
cannot be verified, leave it pending and investigate rather than retrying the
payment.

The local candidate is not approval to deploy. The server alone depends on the
review operation remaining present to block further connector work; connector
1.0.6 does not independently verify complete local history after restart. If
operation history may have been lost or restored, stop and investigate rather
than retrying.

The separate `electron-builder.pos-trial.cjs` configuration enables a local
single-attempt stop for the trial connector. It accepts only SRD 1, creates
`single-srd1-trial.attempt` in its existing user-data directory before issuing
the terminal request, and refuses another attempt or restart while that file
exists. A failed or interrupted attempt also consumes the trial. It has no
automatic reset or recovery; never remove, replace or restore the marker to
retry. It is not tied to a specific invoice and does not limit the server, other
devices, or an older connector. Lost or rolled-back local files, power-loss
durability and pre-existing missing history remain unresolved risks.

New kiosk PIN partial authorizations are disabled by default. The standard
Compose file passes the following trial configuration, but enables no trial
unless separately configured and deployed: `ENABLE_POS_LIVE_SINGLE_TRIAL=1`
together with the exact nonempty
`POS_LIVE_SINGLE_TRIAL_COMPANY_ID`, `POS_LIVE_SINGLE_TRIAL_CONNECTOR_ID` and
`POS_LIVE_SINGLE_TRIAL_INVOICE_ID`. Only that combination may authorize a
payment, and only for SRD 1 while trial mode is active. The server verifies the complete invoice
balance independently. Missing or mismatched settings deny partial
authorization. This switch also enables only the POS route flags required for
the trial, with server-side scope checks for authorization, queue and dispatch.

`ENABLE_POS_LIVE_TRIAL_ONLINE_REVIEW` is separately disabled by default. When
explicitly enabled for the scoped trial, the kiosk can authorize PIN despite
provider history or a valid online claim in review, only after the operator
acknowledges the risk. Processing claims, invoice reservations, online checkout
conflicts, unconfirmed payment records and known confirmed online payments that
are not fully booked remain blocking. The existing claim and provider history
are retained. The administrator must check the provider
and arrange any refund manually: an open link can still be paid, and missing
provider responses or notifications can prevent automatic detection. Turning
off this switch also prevents dispatch of an authorization that used it.
The checks are snapshots, not an atomic lock with the provider: a link may be
paid while authorization or dispatch is being processed, so review remains
necessary even when the checks pass.

The trial switch blocks out-of-scope queued work from delivery during the trial,
but does not prove complete history or stop an older connector using the same
registration from receiving the one allowed command. It does not guard other
payment methods or configuration changes and is not a durable one-attempt
counter. Stop the old connector before running the trial and preserve its data.
The local trial marker and the operating restrictions below remain necessary;
do not assume they eliminate these risks.

For the separately authorized single SRD 1 trial:

1. Before deployment or payment, review the candidate and the history limitation.
   Do not proceed if history completeness is uncertain. Choose one invoice and
   operator, and confirm the invoice balance and currency independently.
   Ensure no other queued authorization can be delivered to the connector.
2. With separate payment approval, authorize SRD 1 once for that invoice.
   Do not issue another payment while waiting, after an error, or after a restart.
3. Stop after the result. Compare the terminal receipt, provider transaction and
   administration for the same payment before manually approving its linked PIN
   notification. If any evidence is missing or disagrees, leave it unapproved
   and investigate; do not retry. Preserve connector credentials and journals.

In an isolated test, deleting the simulated server review record caused the
queue to offer another already-authorized invoice despite the unresolved
earlier operation. A clear queue therefore does not prove complete history.
The trial connector's local stop is not a safe recovery procedure after history
loss; preserve its data and the terminal journals for manual investigation.

The standard `docker-compose.yml` enables the scoped trial routes only through
the default-off trial switch; it does not pass the experimental recovery flags.
A separately approved test environment may add
`docker-compose.pos-experimental.yml` as a Compose override; all its flags
default to `0`, so selecting the override alone does not enable payments.
Do not use it to enable terminal payments without separate approval and a
reviewed recovery procedure. Never reuse production connector credentials or
terminal journals in a separate environment.

For Firebase notifications on Android and Windows, set `FCM_PROJECT_ID` to the
Firebase project ID and `FCM_SERVICE_ACCOUNT_B64` to the base64-encoded
service-account JSON in the Coolify resource's environment settings. The
service account must be authorized to send Firebase Cloud Messaging messages
for that project. Treat the JSON and its encoded value as secrets: do not
commit them or share them in chat. Redeploy the resource after updating its
configuration. The Windows app's Firebase client configuration is separate
and does not replace these server credentials.

## Operations

Use the Coolify resource to redeploy, inspect logs, and restart services. Back up MongoDB regularly; the named volume is persistent storage, not a backup. Before restoring or moving data, back up the `mongo_data` volume using `mongodump` with the configured MongoDB root credentials.

### Cash snapshots and database migration

Compose configures MongoDB 7 as a single-node replica set (`rs0`) with an internal keyfile, so it supports the snapshot transactions used for daily cash balances. A single-node replica set enables transactions but does not provide redundancy. A snapshot records the actual capture time, not an exact end-of-day balance. The task runs at 23:59 Suriname time while the API is running; missed or failed captures are not automatically recreated.

The keyfile initializer checks the MongoDB data volume before startup and refuses existing data unless this setup's marker is present. It also refuses to replace a missing key when the marker exists. Back up the `mongo_keyfile` volume securely along with the database; it contains the internal authentication secret. The replica-set initializer then configures the new, empty database. Existing standalone databases require a planned migration; simply adding `--replSet` is insufficient. The migration must preserve internal authentication, the stable member address (`database:27017`), and the compatible client URI.

Before any production migration:

1. Agree on a maintenance window and rollback procedure; stop application writes for the final standalone backup.
2. Take a complete database backup, store it separately and securely, and verify a restore to an isolated instance with compatible MongoDB and Database Tools versions. Check business data, indexes, authentication, and cash balances. A company JSON export alone is not a full database backup.
3. Rehearse the replica-set configuration and recovery on an isolated copy, using an appropriately protected persistent keyfile or another supported internal authentication method. Verify authentication, member discovery, transaction support, monitoring, and application connectivity. Never expose the database publicly.
4. Only after explicit production approval, migrate with the tested procedure, validate the restored data and application behavior, and monitor `[cash-snapshot]` logs. If validation fails, stop and follow the tested rollback procedure.

The public health endpoint is `https://<your-domain>/api/health`.

## WhatsApp and SMS (Messente)

In Kiosk Beheer, open **Instellingen > WhatsApp & SMS (Messente)**. Each company
has its own Messente configuration under `company_settings.messente`.
Enter the API username and API password from Messente (not the dashboard
login), the registered WhatsApp sender and/or the approved SMS sender name
or number. Both API credentials are encrypted at rest and masked in settings
responses. Blank or masked credentials on save retain the stored values.

The previous Twilio integration is no longer used. Existing Twilio settings
are left untouched in the database, but are not exposed or read for messaging
and are never treated as Messente credentials. Companies must configure and
enable Messente explicitly. Coordinate any existing WhatsApp number migration
with Messente before removing it from the previous provider.

Configure `APP_PUBLIC_URL` as the public HTTPS app origin so images and links
work outside the kiosk. Sending uses `POST https://api.messente.com/v1/omnimessage`
with HTTP Basic authentication and JSON. SMS uses `autoconvert: off` to preserve
the original text; Unicode and long messages can cost multiple SMS segments.

### Text templates

Connect a WhatsApp Business Account to Messente and create approved templates
through Messente or Meta WhatsApp Manager. Save the **template names**, not
Twilio Content SIDs. Set the exact language code (for example `nl` or `en_US`);
all configured templates must use that language. Use exactly these five
positional body variables for receipt and reminder text templates:

| Variable | Value |
|----------|-------|
| `{{1}}` | Tenant name |
| `{{2}}` | Company name |
| `{{3}}` | Amount including currency |
| `{{4}}` | Receipt number, invoice number, period or installment reference |
| `{{5}}` | Receipt/invoice image URL, or tenant portal URL for grouped reminders |

Example receipt: `Hallo {{1}}, {{2}} heeft uw betaling van {{3}} ontvangen. Referentie: {{4}}. Bekijk uw betaalbewijs: {{5}}. Bedankt.`

Example reminder: `Hallo {{1}}, een betalingsherinnering van {{2}} voor {{3}}. Referentie: {{4}}. Bekijk de gegevens: {{5}}. Neem contact op bij vragen.`

Save the approved names in the receipt and reminder fields.
Configured templates are used for kiosk receipts, manually sent receipts and
invoices, paid installment notifications, and manual/automatic payment reminders.
The fixed template replaces free text (including any custom message); the link
replaces the separate media attachment. An empty template name retains
service-message sending, which requires an open 24-hour WhatsApp customer-service
window. Contracts, signature links and power notifications use service messages;
send these within the window or use SMS. Signature requests and tenant PIN
recovery retain their SMS fallback when WhatsApp is rejected synchronously.

Obtain the recipient's WhatsApp opt-in before enabling automatic messages.
Save settings, enter a receiving number with country code, select SMS or
WhatsApp and optionally a template under **Testbericht**, then test.
Messente acceptance is not proof of delivery. The kiosk's **SMS-status** page
shows company SMS messages in pages of 100 recorded after this feature was deployed.
When `APP_PUBLIC_URL` is a publicly reachable HTTPS origin, SMS requests include
a delivery-report callback; reports are authenticated using Messente's HMAC
signature and the API password used to send the message. Keep the route
`/api/public/messente/sms-status/` reachable from Messente. If the origin is
not configured, the overview shows that delivery status is unavailable.
Older message bodies cannot be reconstructed, nor can previously masked parts.
New company SMS history records store the full message encrypted, including
personal links, PINs and recovery codes. Company administrators and
superadministrators can read these messages; protect access accordingly.
Apartment numbers are snapshotted when the tenant is known. Administrators can select and delete
history records, including pending and unconfirmed sends. Deleting a record stops
status tracking but does not cancel the SMS; it may still be delivered.
No automatic request retries are performed: after a network timeout, check
Messente before resending to avoid duplicates. Switching provider does not
remove Meta restrictions or the 24-hour window.

### Receipt image template

For a JPG directly in WhatsApp, create a utility template with an **image header**
and exactly four body variables `{{1}}` to `{{4}}` with the meaning above.
Do not put `{{5}}` in the body and do not add a dynamic URL button.
The settings screen shows the public fictional JPG at
`https://<APP_PUBLIC_URL host>/api/public/whatsapp-receipts/sample.jpg`
for approval/testing; upload it as the header sample if required by Meta.

Example body: `Hallo {{1}}, uw betaling aan {{2}} van {{3}} is ontvangen.
Uw betaalbewijs met referentie {{4}} vindt u als afbeelding bij dit bericht.
Bedankt.`

Save the approved media template's name in **Betaalbewijs als afbeelding**.
It takes priority over the receipt text template. SuriRent supplies the full
signed JPG URL as the header image parameter, not as a body variable.
The token expires after 24 hours and responses are not cached. Test using
**Betaalbewijs-afbeeldingstemplate** to send the fictional sample. Payment
plan notifications without a linked payment fall back to the receipt text
template if configured; otherwise they cannot use the image template.
The existing public receipt-image endpoint is unchanged; the signed URL does
not revoke previously shared URLs.
The signed URL is a bearer link: anyone holding it can access the image while
it is valid, including anyone with access to proxy or server access logs.

### Platform configuration and password recovery

Superadmin **Instellingen > WhatsApp & SMS (Messente)** provides an independent
platform account with encrypted credentials and its own Save and Test buttons.
Only superadmins can read, save or test this configuration. Company messaging
continues to use company credentials, not the platform account.

The kiosk's **Wachtwoord vergeten** offers **E-mail** or **SMS**. SMS recovery
uses the enabled company Messente account, otherwise the platform Messente
account. An enabled company account that rejects a send is not retried through
the platform account. The recipient is the account's stored phone number, or
the company contact phone when the account has none. Accounts without a company
must have their own stored phone number. Missing/failed delivery is logged
without exposing recovery codes; the public response stays generic to avoid
account enumeration. SMS recovery does not require a WhatsApp template.

### Tenant PIN recovery

Optionally configure an approved **authentication** template with the code as
the single body variable `{{1}}` and a **copy-code** button at index 0. SuriRent
sends the code both in the body and the button's URL parameter as required by
WhatsApp authentication templates. This template is used for tenant PIN
recovery. Without it, WhatsApp PIN recovery requires an open service window.
Tenant PIN recovery retains the company's SMS fallback.
