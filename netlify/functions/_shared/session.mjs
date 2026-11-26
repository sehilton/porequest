// Signed-cookie sessions for Microsoft sign-in.
//
// Uses only Web Crypto / Web APIs so the same file works in Netlify
// Functions (Node) and the Netlify Edge Function (Deno) that gates the site.
//
// A cookie value is  base64url(JSON payload) + "." + base64url(HMAC-SHA256)
// signed with the SESSION_SECRET environment variable. Payloads carry their
// own `exp` (ms since epoch) and are rejected once expired.

export var SESSION_COOKIE = "po_session";
export var LOGIN_STATE_COOKIE = "po_login";
export var SESSION_TTL_MS = 8 * 60 * 60 * 1000; // one working day
export var LOGIN_STATE_TTL_MS = 10 * 60 * 1000;

var encoder = new TextEncoder();
var decoder = new TextDecoder();

function toBase64Url(bytes) {
  var binary = "";
  for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text) {
  var b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  var binary = atob(b64);
  var bytes = new Uint8Array(binary.length);
  for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function hmacKey(secret) {
  if (!secret || secret.length < 32) {
    throw new Error("SESSION_SECRET is not set (or shorter than 32 characters).");
  }
  return crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]
  );
}

export async function signValue(payload, secret) {
  var body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  var key = await hmacKey(secret);
  var sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return body + "." + toBase64Url(sig);
}

/** Returns the payload, or null if the value is missing, tampered with, or expired. */
export async function verifyValue(value, secret) {
  if (!value || value.indexOf(".") === -1) return null;
  var parts = value.split(".");
  if (parts.length !== 2) return null;
  try {
    var key = await hmacKey(secret);
    var ok = await crypto.subtle.verify("HMAC", key, fromBase64Url(parts[1]), encoder.encode(parts[0]));
    if (!ok) return null;
    var payload = JSON.parse(decoder.decode(fromBase64Url(parts[0])));
    if (!payload || typeof payload.exp !== "number" || payload.exp < Date.now()) return null;
    return payload;
  } catch (err) {
    return null;
  }
}

export function decodeJwtPayload(jwt) {
  var parts = String(jwt || "").split(".");
  if (parts.length !== 3) throw new Error("Malformed ID token");
  return JSON.parse(decoder.decode(fromBase64Url(parts[1])));
}

export function randomToken() {
  var bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export function readCookie(req, name) {
  var header = req.headers.get("cookie") || "";
  var pieces = header.split(";");
  for (var i = 0; i < pieces.length; i++) {
    var idx = pieces[i].indexOf("=");
    if (idx === -1) continue;
    if (pieces[i].slice(0, idx).trim() === name) return pieces[i].slice(idx + 1).trim();
  }
  return "";
}

export function cookieHeader(name, value, maxAgeSeconds) {
  return (
    name + "=" + value +
    "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + Math.max(0, Math.floor(maxAgeSeconds))
  );
}

/** Only allow same-site relative paths as post-login destinations. */
export function safeReturnTo(value) {
  var v = String(value || "");
  if (v.charAt(0) !== "/" || v.charAt(1) === "/" || v.charAt(1) === "\\") return "/";
  return v;
}

/** The signed-in user ({ email, name, exp }) for a request, or null. */
export async function getSessionUser(req, secret) {
  return verifyValue(readCookie(req, SESSION_COOKIE), secret);
}
