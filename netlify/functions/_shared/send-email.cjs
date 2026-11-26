"use strict";

/**
 * Send an email (optionally with a PDF attachment) through Microsoft 365,
 * using the Microsoft Graph API's sendMail endpoint with app-only
 * (client credentials) authentication.
 *
 * Each email is sent from the mailbox passed as `opts.from` (the
 * requester's own CHPK mailbox), so it shows as coming from them and a
 * copy lands in their Sent Items. If that address isn't a mailbox in the
 * tenant and M365_SENDER_EMAIL is set, the email is sent from that
 * fallback mailbox instead.
 *
 * Required Netlify environment variables:
 *   M365_TENANT_ID      Directory (tenant) ID of the Entra ID app registration
 *   M365_CLIENT_ID      Application (client) ID of the app registration
 *   M365_CLIENT_SECRET  A client secret value for the app registration
 *   M365_SENDER_EMAIL   (optional) fallback mailbox, used only when
 *                       `opts.from` is missing or isn't a tenant mailbox
 *
 * The app registration needs the Microsoft Graph *application* permission
 * Mail.Send, with admin consent granted, so it can send as any mailbox in
 * the tenant. See README.md for setup.
 *
 * @param {object} opts
 * @param {string|string[]} opts.to
 * @param {string} [opts.from] Mailbox address to send from (plain address).
 * @param {string} [opts.replyTo]
 * @param {string} opts.subject
 * @param {string} opts.html
 * @param {Buffer} [opts.pdfBuffer]
 * @param {string} [opts.filename]
 * @returns {Promise<void>}
 */

var cachedToken = null; // { value, expiresAt } — reused across warm invocations

function requireEnv(name) {
  var value = process.env[name];
  if (!value) {
    throw new Error(
      name + " is not set. Add it under Site configuration → Environment " +
      "variables in the Netlify UI, then redeploy."
    );
  }
  return value;
}

async function getAccessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60000) {
    return cachedToken.value;
  }

  var tenantId = requireEnv("M365_TENANT_ID");
  var clientId = requireEnv("M365_CLIENT_ID");
  var clientSecret = requireEnv("M365_CLIENT_SECRET");

  var response = await fetch(
    "https://login.microsoftonline.com/" + encodeURIComponent(tenantId) + "/oauth2/v2.0/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        scope: "https://graph.microsoft.com/.default",
        grant_type: "client_credentials"
      })
    }
  );

  if (!response.ok) {
    var errorText = await response.text();
    throw new Error("Microsoft 365 sign-in failed (" + response.status + "): " + errorText);
  }

  var body = await response.json();
  cachedToken = {
    value: body.access_token,
    expiresAt: Date.now() + (body.expires_in || 3600) * 1000
  };
  return cachedToken.value;
}

function recipient(address) {
  return { emailAddress: { address: address } };
}

function postSendMail(mailbox, accessToken, message) {
  return fetch(
    "https://graph.microsoft.com/v1.0/users/" + encodeURIComponent(mailbox) + "/sendMail",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + accessToken,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ message: message, saveToSentItems: true })
    }
  );
}

async function sendPdfEmail(opts) {
  var fallback = process.env.M365_SENDER_EMAIL || "";
  var sender = (opts.from || "").trim() || fallback;
  if (!sender) {
    throw new Error("No sender mailbox: the requester email is missing and M365_SENDER_EMAIL is not set.");
  }

  var accessToken = await getAccessToken();
  var toList = Array.isArray(opts.to) ? opts.to : [opts.to];

  var message = {
    subject: opts.subject,
    body: { contentType: "HTML", content: opts.html },
    toRecipients: toList.map(recipient)
  };

  if (opts.replyTo) {
    message.replyTo = [recipient(opts.replyTo)];
  }

  if (opts.pdfBuffer) {
    message.attachments = [
      {
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: opts.filename,
        contentType: "application/pdf",
        contentBytes: opts.pdfBuffer.toString("base64")
      }
    ];
  }

  var response = await postSendMail(sender, accessToken, message);

  // 404 = no such mailbox in the tenant (e.g. a typo or non-CHPK address).
  if (response.status === 404 && fallback && sender.toLowerCase() !== fallback.toLowerCase()) {
    response = await postSendMail(fallback, accessToken, message);
  }

  // Graph returns 202 Accepted with an empty body on success.
  if (!response.ok) {
    var errorText = await response.text();
    if (response.status === 404) {
      throw new Error(
        "Couldn't send from " + sender + ": that address isn't a Microsoft 365 mailbox at CHPK. " +
        "Check the email address entered under 'Your email'."
      );
    }
    throw new Error("Microsoft 365 send error (" + response.status + "): " + errorText);
  }
}

module.exports = { sendPdfEmail: sendPdfEmail };
