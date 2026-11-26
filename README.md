# Purchase Order Requisition Form — Netlify edition

A purchase order requisition form: fill it out in the browser, **send it to
your line manager for approval** (who approves or denies it by email), or
**export it to Excel**. Runs natively on Netlify — static frontend +
Netlify Functions, no server to manage.

## Sign-in

The whole site — the form, the how-to page, every `/api/*` route and the
Approve/Deny links — is behind **Microsoft work-account sign-in**, limited
to the CHPK tenant. "Your email" on the form is filled in from the
signed-in account and can't be edited; the server ignores whatever email
the browser sends and always uses the signed-in account, so nobody can
send a requisition as someone else. Sessions last 8 hours.

- `netlify/edge-functions/auth-gate.js` — runs before every request and
  redirects anyone without a valid session to sign in (script calls get a
  JSON 401 instead).
- `netlify/functions/auth.mjs` — `/auth/login`, `/auth/callback`,
  `/auth/logout` and `/auth/me` (OpenID Connect authorization-code flow).
- `netlify/functions/_shared/session.mjs` — HMAC-signed session cookie.

## Approval flow

1. The requester fills in their name, email, and their line manager's
   email, then clicks **Send for approval**. This emails the approver a PDF
   of the requisition plus **Approve** and **Deny** buttons, and saves the
   submission to the `requisitions` Blobs store (status `pending`) so
   those links have something to act on.
2. **Approve** → status becomes `approved`, and the **requester** (not the
   approver) is emailed the PDF and asked to forward it to
   finance@chpk.co.uk themselves — finance is never emailed automatically
   by this app, at their request.
3. **Deny** → the link opens a small page asking for a reason. Submitting
   it emails the requester with the reason; status becomes `denied`.
4. Every email is sent **from the requester's own Microsoft 365 mailbox**
   (the work account they signed in with), so it shows as coming from
   them and a copy lands in their Sent Items. Reply-To is set so replies go
   to the right person: the requester on the approval request, the
   approver on the approved/denied emails. If the address isn't a CHPK
   mailbox (e.g. an account with no mailbox), the optional
   `M365_SENDER_EMAIL` fallback mailbox is used; if that isn't set, the
   requester sees an error.
5. Approve/deny links are single-use: once a decision has been recorded,
   re-clicking either link shows an "already approved/denied" page instead
   of sending duplicate emails.

## Structure

- **Frontend** — `public/index.html`, `public/styles.css`, `public/script.js`.
- **Backend** — Netlify Functions in `netlify/functions/`.
- **Storage** — [Netlify Blobs](https://docs.netlify.com/build/data-and-storage/netlify-blobs/):
  the `requisitions` store holds pending/approved/denied submissions (so
  the approve/deny links have something to look up), and the `uploads`
  store holds Excel exports.

## Routes

| Route | Function | What it does |
|---|---|---|
| `POST /api/submit` | `submit.mjs` | Builds a PDF, saves the requisition as `pending`, and emails the approver a PDF + Approve/Deny links via Microsoft 365 (Graph API) |
| `GET/POST /api/decision` | `decision.mjs` | Handles an Approve/Deny link click: on approve, emails the requester the PDF and asks them to forward it to finance; on deny, shows a reason form and then emails the requester with the reason |
| `GET /api/submissions` | `submissions.mjs` | Lists the 50 most recent requisitions (id, status, requester, vendor, total, …) from the `requisitions` store |
| `POST /api/export` | `export.mjs` | Builds an `.xlsx` and saves it to the `uploads` Blobs store |
| `GET /api/download/:filename` | `download.mjs` | Streams a saved export back to the browser |

`netlify/functions/_shared/` holds the building blocks, all dependency-free
(no npm packages beyond `@netlify/blobs`, used by `requisition-store.mjs`,
`export.mjs`, and `download.mjs`):

- `requisition-store.mjs` — reads/writes the `requisitions` Blobs store:
  creates a `pending` record with a random id + bearer token when a
  requisition is submitted, and flips it to `approved`/`denied` once a
  decision is made.

- `pdf-writer.cjs` — low-level PDF assembly (objects, xref table, text
  layout with the standard Helvetica metrics hardcoded in). Deliberately
  hand-rolled instead of using a library like `pdfkit`: that library loads
  its font-metric files from disk at runtime, which is a well-documented
  way to break once bundled for a serverless function (confirmed on
  Netlify's own support forum). This writer has no runtime file reads at
  all, so it can't hit that failure mode.
- `requisition-pdf.cjs` — the actual page layout (header banner, vendor/
  order panels, paginating line-items table, totals, delivery details),
  built on top of `pdf-writer.cjs`.
- `send-email.cjs` — signs in to Microsoft 365 with client credentials and
  calls the Microsoft Graph `sendMail` endpoint directly with `fetch` (no
  SDK needed) to send the PDF as an attachment.
- `xlsx-writer.mjs` / `form-data.mjs` — unchanged from the Excel-export
  path described in earlier versions of this project.

## Required setup: Microsoft 365 sign-in and email

One Entra ID app registration handles both sign-in and sending email
(through the Microsoft Graph API, from each requester's own mailbox).

1. In the **Microsoft Entra admin center → App registrations → New
   registration**, create an app (e.g. "PO Requisition Form"),
   single-tenant. Note the **Application (client) ID** and **Directory
   (tenant) ID**.
2. **Certificates & secrets → New client secret.** Copy the secret *value*
   (shown once). Note its expiry date — emails stop sending when it
   expires, so set a reminder to rotate it.
3. **API permissions → Add a permission → Microsoft Graph → Application
   permissions → `Mail.Send`**. Also add **Delegated permissions →
   `openid`, `profile`, `email`** (for sign-in). Then click **Grant admin
   consent**.
   **Authentication → Add a platform → Web**, redirect URI
   `https://<your-site>.netlify.app/auth/callback` (plus your custom
   domain if you use one, and `http://localhost:8888/auth/callback` for
   local development). Under *Front-channel logout URL* you can leave it
   blank. Deploy previews and branch deploys have their own URLs, so
   sign-in only works on them if you add their callback URLs too.
4. `Mail.Send` (application) lets the app send as *any* mailbox in the
   tenant, which is what sending from each requester's own address needs.
   If some mailboxes should never be used (e.g. directors, finance), you
   can scope the app to a mail-enabled security group of staff with an
   Exchange Online RBAC for Applications role assignment (or the older
   `New-ApplicationAccessPolicy` cmdlet).
5. In the Netlify UI: **Site configuration → Environment variables**, add:
   - `M365_TENANT_ID` — Directory (tenant) ID
   - `M365_CLIENT_ID` — Application (client) ID
   - `M365_CLIENT_SECRET` — the secret value from step 2
   - `SESSION_SECRET` — a long random string (at least 32 characters)
     used to sign the session cookie, e.g. the output of
     `openssl rand -base64 48`. Changing it signs everyone out.
   - `M365_SENDER_EMAIL` — *optional* fallback mailbox (e.g. a shared
     mailbox), used only if the requester's account has no mailbox
6. Redeploy (environment variable changes need a new deploy to take
   effect). `RESEND_API_KEY` and `REQUISITION_FROM_EMAIL` are no longer
   used and can be deleted.

Without these set, clicking **Send for approval** returns a clear error
naming the missing variable, rather than failing silently. Sent emails
appear in the requester's **Sent Items**.

## Business rules built into the form

- **VAT registered = No** → every line's VAT and the VAT total are forced
  to £0.00 and excluded from the calculation entirely (not just hidden).
  Switching back to Yes recalculates normally.
- **Recovery from client**, per line item:
  - **Yes** → *Details of recovery* and *Reason for non-recovery* become
    required — the browser blocks Submit/Export with a validation message
    until they're filled in.
  - **No** (or unset) → those two fields are disabled and cleared, since
    they don't apply.

## Deploying

1. Push this folder to a Git repo and connect it in the Netlify UI (or run
   `netlify deploy --prod`). Netlify reads `netlify.toml`, publishes
   `public/`, and deploys everything in `netlify/functions/` automatically.
2. Set the `M365_*` environment variables above.
3. That's it — no build command, no database to provision.

## Local development

```bash
npx netlify-cli dev
```

Set the `M365_*` variables in a local `.env` file so `netlify dev` picks them up — otherwise Submit will return
the "not configured" error locally, which is expected without a key.

## If you need a record of what was submitted

Every submission is saved as a JSON record in the `requisitions` Blobs
store (`requisition-store.mjs`), with a `status` of `pending`, `approved`,
or `denied`. `GET /api/submissions` lists the 50 most recent. The email
requester's Sent Items folder (which keeps every sent email with its PDF
attachment) is the other record — the PDF isn't
stored on its own, it's rebuilt from the saved JSON whenever a denial
email needs to be sent. Finance never receives an automated email in this
flow; once approved, forwarding the PDF to finance is a manual step (see
Approval flow above).
