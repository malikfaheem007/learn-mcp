import { describePlan, PLAN_IDS, PLANS } from "./plans";

// The small pages a person sees while connecting this server from Claude or
// ChatGPT. Better Auth redirects to them during the OAuth flow:
//
// 1. /sign-in: sign in, or create an account, with email and password.
// 2. /select-company: only for someone in two or more companies: pick the
//    company this connection will work in.
// 3. /consent: allow (or deny) the app access to that company's sales data.
//
// And one page outside the flow:
//
// 4. /invitations: sign in and accept an invitation to join a company.
//
// The first three get a signed query string from Better Auth (client_id, scope,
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
  .choice { display: flex; gap: 0.5rem; align-items: center; margin-top: 0.5rem; }
  .choice input { width: auto; margin: 0; }
  li { margin-top: 0.6rem; }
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

// Shared browser code: the signed-in user's companies, and the one picked on
// this session. Both come from Better Auth with the session cookie.
const COMPANIES = `
  async function getJson(path) {
    const res = await fetch("/api/auth" + path);
    return res.ok ? res.json() : null;
  }
  async function companies() {
    const [list, session] = await Promise.all([getJson("/organization/list"), getJson("/get-session")]);
    return { list: Array.isArray(list) ? list : [], active: session && session.session ? session.session.activeOrganizationId : null };
  }
`;

export function selectCompanyPage(): Response {
  return page(
    "Choose a company",
    `<h1>Which company?</h1>
<p>You belong to more than one company. This connection will work in the one you choose, and only that one. To use another company later, disconnect the app and connect again.</p>
<form id="form">
  <div id="list"><p class="muted">Loading your companies...</p></div>
  <button id="submit" type="submit">Continue</button>
</form>
<p id="error" class="error" role="alert"></p>`,
    `${POST_AND_FOLLOW}
${COMPANIES}
  const listEl = document.getElementById("list");
  const errorEl = document.getElementById("error");
  companies().then(({ list, active }) => {
    listEl.textContent = "";
    if (list.length === 0) { errorEl.textContent = "Your session has ended. Go back to the app and connect again."; return; }
    list.forEach((org, i) => {
      const label = document.createElement("label");
      label.className = "choice";
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "company";
      input.value = org.id;
      input.checked = active ? org.id === active : i === 0;
      label.append(input, document.createTextNode(org.name));
      listEl.append(label);
    });
  });
  document.getElementById("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const picked = document.querySelector("input[name=company]:checked");
    if (!picked) { errorEl.textContent = "Choose a company first."; return; }
    // Make it the session's active company (Better Auth checks you are a
    // member), then let the OAuth flow continue: it won't ask again.
    const res = await fetch("/api/auth/organization/set-active", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ organizationId: picked.value }),
    }).catch(() => null);
    if (!res || !res.ok) { errorEl.textContent = "Could not choose that company. Try again."; return; }
    postAndFollow("/oauth2/continue", { postLogin: true }, errorEl);
  });`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access to your sales data?",
    `<h1>Allow access to your sales data?</h1>
<p>This app wants to use <strong id="company">your company</strong>'s Stockroom data:</p>
<p><code id="client"></code></p>
<p>It asks to:</p>
<ul id="scopes"></ul>
<p class="muted">It will act as you, in this company only, and never do more than your role there allows: only an admin can change settings and members, whatever this app is allowed. Only allow apps you trust.</p>
<button id="allow" type="button">Allow</button>
<button id="deny" type="button">Deny</button>
<p id="error" class="error" role="alert"></p>`,
    `${POST_AND_FOLLOW}
${COMPANIES}
  const params = new URLSearchParams(location.search);
  document.getElementById("client").textContent = params.get("client_id") || "(unknown app)";
  // Each scope in plain words (src/scopes.ts). A scope this page doesn't
  // know is shown as it is, never hidden.
  const meaning = {
    "stockroom:read": "Read your company's sales, customers, products and reports",
    "stockroom:write": "Record orders, use drafts and start reports",
    "stockroom:events": "Send your company's new orders and targets to a web address the app chooses",
    "stockroom:admin": "Run the company: members, settings, playbook, policy documents, imports and publishing reports",
    "offline_access": "Stay connected without asking you to sign in every hour",
  };
  const scopeList = document.getElementById("scopes");
  for (const scope of (params.get("scope") || "").split(" ").filter(Boolean)) {
    if (["openid", "profile", "email"].includes(scope)) continue; // who you are: shown above
    const item = document.createElement("li");
    item.textContent = meaning[scope] || scope;
    scopeList.appendChild(item);
  }
  const errorEl = document.getElementById("error");
  // Name the company the token will speak for. (The server decides it; this
  // only shows it.)
  companies().then(({ list, active }) => {
    const org = list.find((o) => o.id === active) || (list.length === 1 ? list[0] : null);
    if (org) document.getElementById("company").textContent = org.name;
  });
  document.getElementById("allow").addEventListener("click", () => postAndFollow("/oauth2/consent", { accept: true }, errorEl));
  document.getElementById("deny").addEventListener("click", () => postAndFollow("/oauth2/consent", { accept: false }, errorEl));`,
  );
}

export function invitationsPage(): Response {
  return page(
    "Your Stockroom invitations",
    `<h1>Your Stockroom invitations</h1>
<div id="signed-out" hidden>
  <p>Sign in, or create an account, with the email address you were invited at.</p>
  <form id="form">
    <label id="name-row" hidden>Your name <input id="name" autocomplete="name" maxlength="100"></label>
    <label>Email <input id="email" type="email" autocomplete="email" required></label>
    <label>Password <input id="password" type="password" autocomplete="current-password" minlength="8" required></label>
    <button id="submit" type="submit">Sign in</button>
  </form>
  <p><a href="#" id="toggle">New here? Create an account</a></p>
</div>
<div id="signed-in" hidden>
  <p class="muted">Signed in as <strong id="me"></strong>. <a href="#" id="sign-out">Sign out</a></p>
  <ul id="list"></ul>
  <p class="muted">After you accept, go back to Claude or ChatGPT, disconnect Stockroom and connect again, and pick the company.</p>
</div>
<p id="message" role="status"></p>
<p id="error" class="error" role="alert"></p>`,
    `
  const $ = (id) => document.getElementById(id);
  const say = (text) => { $("message").textContent = text; $("error").textContent = ""; };
  const fail = (text) => { $("error").textContent = text; };
  async function call(path, method, body) {
    const res = await fetch("/api/auth" + path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    }).catch(() => null);
    if (!res) return { ok: false, data: { message: "Could not reach the server. Try again." } };
    return { ok: res.ok, data: await res.json().catch(() => ({})) };
  }
  let creating = false;
  $("toggle").addEventListener("click", (e) => {
    e.preventDefault();
    creating = !creating;
    $("name-row").hidden = !creating;
    $("submit").textContent = creating ? "Create account" : "Sign in";
    $("toggle").textContent = creating ? "Have an account? Sign in" : "New here? Create an account";
  });
  $("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = $("email").value.trim();
    const password = $("password").value;
    const result = creating
      ? await call("/sign-up/email", "POST", { name: $("name").value.trim() || email, email, password })
      : await call("/sign-in/email", "POST", { email, password });
    if (!result.ok) return fail(result.data.message || "Could not sign in.");
    show();
  });
  $("sign-out").addEventListener("click", async (e) => {
    e.preventDefault();
    await call("/sign-out", "POST", {});
    show();
  });
  async function show() {
    const session = (await call("/get-session", "GET")).data;
    const signedIn = Boolean(session && session.user);
    $("signed-out").hidden = signedIn;
    $("signed-in").hidden = !signedIn;
    if (!signedIn) return;
    $("me").textContent = session.user.email;
    const { ok, data } = await call("/organization/list-user-invitations", "GET");
    const open = ok && Array.isArray(data) ? data.filter((i) => i.status === "pending" && new Date(i.expiresAt) > new Date()) : [];
    const list = $("list");
    list.textContent = "";
    if (open.length === 0) { say("You have no open invitations for this email address."); return; }
    say("");
    for (const invitation of open) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Accept";
      button.addEventListener("click", async () => {
        const result = await call("/organization/accept-invitation", "POST", { invitationId: invitation.id });
        if (!result.ok) return fail(result.data.message || "Could not accept the invitation.");
        say("You are now a member of " + invitation.organizationName + ".");
        item.remove();
      });
      item.append(document.createTextNode(invitation.organizationName + " invites you as " + invitation.role + " "), button);
      list.append(item);
    }
  }
  show();`,
  );
}

// ------------------------------------------------- plans and payment (step 20)

// The public plans page: what each plan costs and allows, and how to
// upgrade. No checkout here: an upgrade starts from the upgrade_plan tool,
// which records the session for the signed-in company, so this page needs no
// sign-in and holds no secret. Everything on it comes from src/plans.ts.
export function plansPage(): Response {
  const items = PLAN_IDS.map((id) => `<li>${describePlan(PLANS[id])}.</li>`).join("\n");
  return page(
    "Stockroom plans",
    `<h1>Stockroom plans</h1>
<ul>
${items}
</ul>
<p class="muted">Limits count per company, per calendar month (UTC), and start again on the 1st. Seeing your own plan and usage never counts.</p>
<h2>How to upgrade</h2>
<p>An owner or admin of your company asks Stockroom in Claude or ChatGPT to upgrade (for example "upgrade us to Pro"). Stockroom gives a link to Stripe's secure Checkout page; you pay there, never in the chat, and the plan changes within seconds.</p>
<p class="muted">This is a bootcamp server: Stripe runs in test mode, and no real card is ever charged.</p>`,
    "",
  );
}

export function billingDonePage(): Response {
  return page(
    "Payment received",
    `<h1>Payment received</h1>
<p>Thank you. Stripe is confirming your payment with Stockroom, and your company's plan changes within a few seconds.</p>
<p>You can close this tab and go back to Claude or ChatGPT.</p>`,
    "",
  );
}

export function billingCancelledPage(): Response {
  return page(
    "Checkout cancelled",
    `<h1>Checkout cancelled</h1>
<p>Nothing was charged and your plan hasn't changed.</p>
<p>You can close this tab. To try again, ask Stockroom in Claude or ChatGPT to upgrade.</p>`,
    "",
  );
}
