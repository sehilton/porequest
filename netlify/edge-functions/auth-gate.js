// Gates the whole site (pages, assets and /api/*) behind Microsoft sign-in.
// Anyone without a valid session cookie is sent to /auth/login, which
// brings them back to the page they asked for once they've signed in.

import { getSessionUser } from "../functions/_shared/session.mjs";

export default async (request, context) => {
  var user = null;
  try {
    user = await getSessionUser(request, Netlify.env.get("SESSION_SECRET"));
  } catch (err) {
    return new Response("Sign-in is not configured: " + err.message, { status: 500 });
  }

  if (user) return context.next();

  var url = new URL(request.url);

  // Browser page loads (including approvers clicking Approve/Deny links in
  // an email) get redirected to sign in; script calls get a JSON 401.
  var isPageLoad = request.method === "GET" && (request.headers.get("accept") || "").includes("text/html");

  if (!isPageLoad) {
    return new Response(
      JSON.stringify({ ok: false, error: "Your sign-in has expired. Please reload the page and sign in again." }),
      { status: 401, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }
    );
  }

  var returnTo = url.pathname + url.search;
  return new Response(null, {
    status: 302,
    headers: {
      Location: "/auth/login?returnTo=" + encodeURIComponent(returnTo),
      "Cache-Control": "no-store"
    }
  });
};

export const config = {
  path: "/*",
  excludedPath: ["/auth/*"]
};
