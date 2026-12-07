// The two small pages a person sees while connecting this server from Claude
// or ChatGPT. Better Auth redirects to them during the OAuth flow:
//
// 1. /sign-in: sign in, or create an account, with email and password.
// 2. /consent: allow (or deny) the app access to your company's sales data.
//
// Both pages get a signed query string from Better Auth (client_id, scope,
// sig, ...). They send it back unchanged as `oauth_query`, which lets Better
// Auth continue the same OAuth flow and send the person back to the app.
//
// Nothing from the URL is written into the HTML on the server. The script
// reads it in the browser and shows it with textContent, so a crafted link
// can't inject markup. A fresh nonce per response lets only our own script run.

const STYLE = `
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin-top: 0.8rem; font-size: 0.9rem; }
  /* "display: block" above would otherwise override the hidden attribute and
     show the name field in sign-in mode, which hides which mode you are in. */
  [hidden] { display: none; }
  input { width: 100%; box-sizing: border-box; padding: 0.5rem; margin-top: 0.2rem; font-size: 1rem; }
  button { margin-top: 1rem; padding: 0.55rem 1rem; font-size: 1rem; cursor: pointer; }
  .muted { color: #59636e; font-size: 0.9rem; }
  .error { color: #b3261e; }
  code { word-break: break-all; }
`;

function page(title: string, body: string, script: string): Response {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
${body}
<script nonce="${nonce}">${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // Only our own script and style run; requests go only to this Worker;
      // the page can't be framed (so nobody can trick a click on Allow).
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// Shared browser code: POST JSON to Better Auth, then follow the redirect it
// returns (back into the OAuth flow, and from there back to the app).
const POST_AND_FOLLOW = `
  const oauthQuery = location.search.slice(1);
  async function postAndFollow(path, body, errorEl) {
    errorEl.textContent = "";
    let res;
    try {
      res = await fetch("/api/auth" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
      });
    } catch {
      // fetch only throws when the request never got an answer (network
      // dropped, connection reset). Say so, instead of doing nothing.
      errorEl.textContent = "Could not reach the server. Check your connection and try again.";
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      errorEl.textContent = data.message || data.error_description || "Something went wrong. Please try again.";
      return;
    }
    if (data.url) { location.href = data.url; return; }
    errorEl.textContent = "Done. You can close this tab and return to the app.";
  }
`;

export function signInPage(): Response {
  return page(
    "Sign in to Stockroom sales",
    `<h1>Sign in to Stockroom sales</h1>
<p class="muted">An app is asking to read your company's sales data. Sign in, or create an account, to continue.</p>
<form id="form">
  <label id="name-row" hidden>Your name <input id="name" autocomplete="name" maxlength="100"></label>
  <label>Email <input id="email" type="email" autocomplete="email" required></label>
  <label>Password <input id="password" type="password" autocomplete="current-password" minlength="8" required></label>
  <button id="submit" type="submit">Sign in</button>
</form>
<p><a href="#" id="toggle">New here? Create an account</a></p>
<p id="error" class="error" role="alert"></p>`,
    `${POST_AND_FOLLOW}
  let creating = false;
  const $ = (id) => document.getElementById(id);
  $("toggle").addEventListener("click", (e) => {
    e.preventDefault();
    creating = !creating;
    $("name-row").hidden = !creating;
    $("submit").textContent = creating ? "Create account" : "Sign in";
    $("toggle").textContent = creating ? "Have an account? Sign in" : "New here? Create an account";
    $("password").autocomplete = creating ? "new-password" : "current-password";
  });
  $("form").addEventListener("submit", (e) => {
    e.preventDefault();
    const email = $("email").value.trim();
    const password = $("password").value;
    if (creating) {
      const name = $("name").value.trim() || email;
      postAndFollow("/sign-up/email", { name, email, password }, $("error"));
    } else {
      postAndFollow("/sign-in/email", { email, password }, $("error"));
    }
  });`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access to your sales data?",
    `<h1>Allow access to your sales data?</h1>
<p>This app wants to use your company's Stockroom sales data:</p>
<p><code id="client"></code></p>
<p class="muted">Requested access: <span id="scope"></span></p>
<p class="muted">It will act as you, in your company, and can read your company's sales, customers and products. It can't change them. Only allow apps you trust.</p>
<button id="allow" type="button">Allow</button>
<button id="deny" type="button">Deny</button>
<p id="error" class="error" role="alert"></p>`,
    `${POST_AND_FOLLOW}
  const params = new URLSearchParams(location.search);
  document.getElementById("client").textContent = params.get("client_id") || "(unknown app)";
  document.getElementById("scope").textContent = params.get("scope") || "(none)";
  const errorEl = document.getElementById("error");
  document.getElementById("allow").addEventListener("click", () => postAndFollow("/oauth2/consent", { accept: true }, errorEl));
  document.getElementById("deny").addEventListener("click", () => postAndFollow("/oauth2/consent", { accept: false }, errorEl));`,
  );
}
