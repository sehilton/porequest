// Microsoft work-account sign-in (OpenID Connect authorization-code flow).
//
//   /auth/login     → redirects to Microsoft sign-in
//   /auth/callback  → Microsoft redirects back here; we exchange the code,
//                     check the ID token and set the session cookie
//   /auth/logout    → clears the session and signs out of Microsoft
//   /auth/me        → { email, name } of the signed-in user (JSON)
//
// Uses the same Entra ID app registration as email sending, with the
// tenant-specific authority, so only CHPK accounts can sign in.

import {
  SESSION_COOKIE, LOGIN_STATE_COOKIE, SESSION_TTL_MS, LOGIN_STATE_TTL_MS,
  signValue, verifyValue, decodeJwtPayload, randomToken, readCookie,
  cookieHeader, safeReturnTo, getSessionUser
} from "./_shared/session.mjs";

export const config = { path: ["/auth/login", "/auth/callback", "/auth/logout", "/auth/me"] };

function env(name) {
  var value = process.env[name];
  if (!value) throw new Error(name + " is not set in the Netlify environment variables.");
  return value;
}

function authority() {
  return "https://login.microsoftonline.com/" + encodeURIComponent(env("M365_TENANT_ID")) + "/oauth2/v2.0";
}

function redirect(location, cookies) {
  var headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  (cookies || []).forEach(function (c) { headers.append("Set-Cookie", c); });
  return new Response(null, { status: 302, headers: headers });
}

function errorPage(status, message) {
  var safe = String(message).replace(/[&<>]/g, function (c) {
    return c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;";
  });
  return new Response(
    "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Sign-in problem</title></head>" +
    "<body style=\"font-family:Arial,sans-serif;max-width:520px;margin:60px auto;padding:0 16px;color:#1E2433;\">" +
    "<h1 style=\"font-size:20px;\">Couldn't sign you in</h1><p>" + safe + "</p>" +
    "<p><a href=\"/auth/login\">Try again</a></p></body></html>",
    { status: status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
  );
}

async function login(req, url) {
  var state = randomToken();
  var nonce = randomToken();
  var returnTo = safeReturnTo(url.searchParams.get("returnTo"));

  var loginCookie = await signValue(
    { state: state, nonce: nonce, returnTo: returnTo, exp: Date.now() + LOGIN_STATE_TTL_MS },
    env("SESSION_SECRET")
  );

  var params = new URLSearchParams({
    client_id: env("M365_CLIENT_ID"),
    response_type: "code",
    redirect_uri: url.origin + "/auth/callback",
    response_mode: "query",
    scope: "openid profile email",
    state: state,
    nonce: nonce
  });

  return redirect(authority() + "/authorize?" + params.toString(), [
    cookieHeader(LOGIN_STATE_COOKIE, loginCookie, LOGIN_STATE_TTL_MS / 1000)
  ]);
}

async function callback(req, url) {
  var secret = env("SESSION_SECRET");

  if (url.searchParams.get("error")) {
    return errorPage(401, url.searchParams.get("error_description") || url.searchParams.get("error"));
  }

  var loginState = await verifyValue(readCookie(req, LOGIN_STATE_COOKIE), secret);
  if (!loginState || loginState.state !== url.searchParams.get("state")) {
    return errorPage(400, "Your sign-in session expired or didn't match. Please try again.");
  }

  var code = url.searchParams.get("code");
  if (!code) return errorPage(400, "Microsoft didn't return a sign-in code.");

  var tokenResponse = await fetch(authority() + "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env("M365_CLIENT_ID"),
      client_secret: env("M365_CLIENT_SECRET"),
      grant_type: "authorization_code",
      code: code,
      redirect_uri: url.origin + "/auth/callback",
      scope: "openid profile email"
    })
  });

  if (!tokenResponse.ok) {
    return errorPage(401, "Microsoft rejected the sign-in (" + tokenResponse.status + "): " + (await tokenResponse.text()));
  }

  // The ID token came straight from Microsoft's token endpoint over TLS,
  // authenticated with our client secret, so its signature doesn't need
  // re-checking (OIDC Core §3.1.3.7). We still check who it's for.
  var claims = decodeJwtPayload((await tokenResponse.json()).id_token);

  if (claims.aud !== env("M365_CLIENT_ID")) return errorPage(401, "ID token audience mismatch.");
  if (claims.tid !== env("M365_TENANT_ID")) return errorPage(403, "Please sign in with your CHPK work account.");
  if (claims.nonce !== loginState.nonce) return errorPage(401, "ID token nonce mismatch.");
  if (!claims.exp || claims.exp * 1000 < Date.now()) return errorPage(401, "ID token has expired.");

  var email = String(claims.email || claims.preferred_username || "").trim().toLowerCase();
  if (!email || email.indexOf("@") === -1) {
    return errorPage(403, "Your Microsoft account doesn't have an email address we can use.");
  }

  var session = await signValue(
    { email: email, name: claims.name || "", exp: Date.now() + SESSION_TTL_MS },
    secret
  );

  return redirect(safeReturnTo(loginState.returnTo), [
    cookieHeader(SESSION_COOKIE, session, SESSION_TTL_MS / 1000),
    cookieHeader(LOGIN_STATE_COOKIE, "", 0)
  ]);
}

function logout(req, url) {
  var params = new URLSearchParams({ post_logout_redirect_uri: url.origin + "/" });
  return redirect(authority() + "/logout?" + params.toString(), [cookieHeader(SESSION_COOKIE, "", 0)]);
}

async function me(req) {
  var user = await getSessionUser(req, env("SESSION_SECRET"));
  var body = user ? { ok: true, email: user.email, name: user.name } : { ok: false };
  return new Response(JSON.stringify(body), {
    status: user ? 200 : 401,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

export default async (req) => {
  var url = new URL(req.url);
  try {
    switch (url.pathname) {
      case "/auth/login": return await login(req, url);
      case "/auth/callback": return await callback(req, url);
      case "/auth/logout": return logout(req, url);
      case "/auth/me": return await me(req);
      default: return new Response("Not found", { status: 404 });
    }
  } catch (err) {
    return errorPage(500, err && err.message ? err.message : String(err));
  }
};
