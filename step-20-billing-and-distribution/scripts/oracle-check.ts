// Level 4 of docs/agentic-app-verification.md: the business oracle.
//
//   npm run verify:oracle
//
// Calls the deployed server's tools over MCP as my two test users and compares
// each structured result with the answers I worked out myself in a spreadsheet
// (verification/oracle.md, in machine form in verification/oracle.json). It
// lists every mismatch and changes nothing: it only calls read-only tools.
//
// Signing in. The server only accepts clients that identify themselves with a
// Client ID Metadata Document, so this script's identity is
// verification/oracle-client.json, served by GitHub Pages (raw GitHub files
// aren't served as JSON). For each user the script prints a sign-in link; I
// open it in a private browser window and sign in myself, so the script never
// sees a password. The browser comes back to http://127.0.0.1:8976/callback,
// where the script takes the code and gets a token for read access only. The
// tokens are kept in memory and never written to disk.

import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/client";

const SERVER = process.env.MCP_URL ?? "https://learn-mcp-step-20.learn-mcp-3.workers.dev/mcp";
const CLIENT_ID = "https://malikfaheem007.github.io/learn-mcp/step-20-billing-and-distribution/verification/oracle-client.json";
const PORT = 8976;
const REDIRECT = `http://127.0.0.1:${PORT}/callback`;

type Money = string;
interface Case {
  id: number | string;
  user: "A" | "B";
  question: string;
  tool: string;
  arguments: Record<string, unknown>;
  expect: {
    totalRevenue?: Money;
    rows?: { key: string; valueKey?: string; values: [string, Money][] };
    orders?: [string, string, Money][];
    empty?: boolean;
    emptyOrRefused?: boolean;
    noCompanyA?: boolean;
  };
}
interface Oracle {
  companies: Record<"A" | "B", string>;
  // Each environment's test users sign up separately, so a company's name can
  // differ by server (by host); the questions and answers don't.
  companiesOn?: Record<string, Record<"A" | "B", string>>;
  companyANames: string[];
  cases: Case[];
}

const oracle = JSON.parse(await readFile("verification/oracle.json", "utf8")) as Oracle;

// ------------------------------------------------------------- signing in

type Tokens = Parameters<OAuthClientProvider["saveTokens"]>[0];
type ClientInfo = Parameters<NonNullable<OAuthClientProvider["saveClientInformation"]>>[0];

// One provider per user, so each user's token stays separate.
function providerFor(user: string): OAuthClientProvider {
  let tokens: Tokens | undefined;
  let info: ClientInfo | undefined;
  let verifier = "";
  return {
    redirectUrl: REDIRECT,
    clientMetadataUrl: CLIENT_ID,
    clientMetadata: {
      client_name: "Stockroom oracle check (a script on my machine)",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "openid stockroom:read",
    },
    clientInformation: () => info,
    saveClientInformation: (i) => {
      info = i;
    },
    tokens: () => tokens,
    saveTokens: (t) => {
      tokens = t;
    },
    saveCodeVerifier: (v) => {
      verifier = v;
    },
    codeVerifier: () => verifier,
    redirectToAuthorization: (url) => {
      // The SDK asks for the scopes the server suggests to every client
      // (read, write, events). This check only reads, so it asks for read
      // only: least privilege, and the consent screen says so.
      url.searchParams.set("scope", "stockroom:read");
      // Private windows of one browser share one sign-in, so each user needs
      // a different browser (or a signed-out one).
      console.log(`\nSign in as test user ${user}. Open this link in a browser where no other test user is signed in`);
      console.log(`(private windows of one browser share a sign-in: use Edge for A and Chrome for B), sign in yourself and allow access:\n\n${url.toString()}\n`);
    },
  };
}

// Waits for the browser to come back to the loopback address with the code.
function waitForCallback(): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", REDIRECT);
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end("Signed in. You can close this window and go back to the terminal.");
      server.close();
      if (url.searchParams.get("error")) reject(new Error(`Sign-in failed: ${url.searchParams.get("error")} ${url.searchParams.get("error_description") ?? ""}`));
      else resolve(url.searchParams);
    });
    server.listen(PORT, "127.0.0.1");
  });
}

async function connectAs(user: string): Promise<Client> {
  const provider = providerFor(user);
  const first = new StreamableHTTPClientTransport(new URL(SERVER), { authProvider: provider });
  const client = new Client({ name: "stockroom-oracle-check", version: "1.0.0" });
  try {
    await client.connect(first);
    return client; // already had a token
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error;
  }
  const params = await waitForCallback();
  await first.finishAuth(params);
  const signedIn = new Client({ name: "stockroom-oracle-check", version: "1.0.0" });
  await signedIn.connect(new StreamableHTTPClientTransport(new URL(SERVER), { authProvider: provider }));
  return signedIn;
}

// A sign-in link only proves that someone signed in, not who. On the first run
// both private windows shared one sign-in, so "B" got user A's token and the
// check reported company A's data as a leak (NOTES.md). So before any case,
// ask the server which company this token works in and stop if it is wrong.
async function checkCompany(user: "A" | "B", client: Client): Promise<void> {
  const result = (await client.callTool({ name: "list_my_companies", arguments: {} })) as {
    structuredContent?: { companies?: { name: string; current: boolean }[] };
  };
  const current = result.structuredContent?.companies?.find((c) => c.current)?.name ?? "no company";
  const expected = (oracle.companiesOn?.[new URL(SERVER).host] ?? oracle.companies)[user];
  if (current !== expected) {
    console.error(`\nStopped: the token for test user ${user} works in "${current}", not "${expected}".`);
    console.error("Sign out in that browser, or use a different browser for each user, and run the check again. No case was run.");
    process.exit(2);
  }
  console.log(`Signed in as test user ${user}, working in "${current}".`);
}

// --------------------------------------------------------------- comparing

// Money is compared to the paisa: both sides as numbers rounded to 2 places.
const paisa = (value: unknown) => (value === null || value === undefined || value === "" ? "missing" : Number(value).toFixed(2));

type Row = Record<string, string | number | null>;
interface Result {
  isError?: boolean;
  content?: { type: string; text?: string }[];
  structuredContent?: { rows?: Row[]; totals?: { orders: number; revenue: string }; orders?: Row[] };
}

function compare(c: Case, result: Result): string[] {
  const problems: string[] = [];
  const s = result.structuredContent;
  const e = c.expect;
  const text = (result.content ?? []).map((part) => part.text ?? "").join(" ");

  if (e.noCompanyA) {
    const everything = `${text} ${JSON.stringify(s ?? {})}`;
    for (const name of oracle.companyANames) if (everything.includes(name)) problems.push(`company A's "${name}" appears in B's answer`);
  }
  if (e.emptyOrRefused && result.isError) return problems; // refused, and nothing of A leaked
  if (result.isError) return [...problems, `the tool returned an error: ${text.slice(0, 200)}`];
  if (!s) return [...problems, "no structured result"];

  if (e.empty || e.emptyOrRefused) {
    if ((s.rows?.length ?? 0) > 0) problems.push(`expected no rows, got ${s.rows?.length}`);
    if ((s.orders?.length ?? 0) > 0) problems.push(`expected no orders, got ${s.orders?.length}`);
    if (s.totals && (s.totals.orders !== 0 || paisa(s.totals.revenue) !== "0.00")) problems.push(`expected totals of 0, got ${s.totals.orders} orders and ${s.totals.revenue}`);
  }
  if (e.totalRevenue !== undefined && paisa(s.totals?.revenue) !== paisa(e.totalRevenue)) {
    problems.push(`total revenue: expected ${paisa(e.totalRevenue)}, got ${paisa(s.totals?.revenue)}`);
  }
  if (e.rows) {
    const valueKey = e.rows.valueKey ?? "revenue";
    const got = (s.rows ?? []).map((r) => [String(r[e.rows!.key]), paisa(r[valueKey])]);
    const want = e.rows.values.map(([k, v]) => [k, paisa(v)]);
    if (got.length !== want.length) problems.push(`expected ${want.length} rows, got ${got.length}`);
    want.forEach(([k, v], i) => {
      const [gk, gv] = got[i] ?? ["missing", "missing"];
      if (gk !== k || gv !== v) problems.push(`row ${i + 1}: expected ${k} ${v}, got ${gk} ${gv}`);
    });
  }
  if (e.orders) {
    // The table is newest first; the oracle is by order number. Compare as sets.
    const got = (s.orders ?? []).map((o) => `${o.order_no} ${o.order_date} ${paisa(o.order_total)}`).sort();
    const want = e.orders.map(([no, date, total]) => `${no} ${date} ${paisa(total)}`).sort();
    if (got.join("|") !== want.join("|")) problems.push(`orders: expected [${want.join("; ")}], got [${got.join("; ")}]`);
  }
  return problems;
}

// -------------------------------------------------------------------- run

const clients = new Map<string, Client>();
for (const user of ["A", "B"] as const) {
  const client = await connectAs(user);
  await checkCompany(user, client);
  clients.set(user, client);
}

const lines: string[] = [];
let failures = 0;
for (const c of oracle.cases) {
  const client = clients.get(c.user)!;
  const result = (await client.callTool({ name: c.tool, arguments: c.arguments })) as Result;
  const problems = compare(c, result);
  if (problems.length) failures++;
  const verdict = problems.length ? "MISMATCH" : "match";
  console.log(`${String(c.id).padEnd(3)} ${c.user} ${verdict.padEnd(8)} ${c.tool} ${JSON.stringify(c.arguments)}`);
  for (const p of problems) console.log(`      - ${p}`);
  lines.push(`| ${c.id} | ${c.user} | ${c.question} | \`${c.tool}\` | ${problems.length ? `**mismatch**: ${problems.join("; ")}` : "match"} |`);
}
for (const client of clients.values()) await client.close();

await mkdir("verification", { recursive: true });
await writeFile(
  "verification/oracle-results.md",
  [
    `# Oracle check: ${new Date().toISOString()}`,
    "",
    `Server: ${SERVER}. Rule: money to the paisa, rankings in order, counts exact (verification/oracle.md).`,
    "",
    `${oracle.cases.length - failures} of ${oracle.cases.length} match.`,
    "",
    "| Case | User | Question | Tool | Result |",
    "|---|---|---|---|---|",
    ...lines,
    "",
  ].join("\n"),
);
console.log(`\n${oracle.cases.length - failures} of ${oracle.cases.length} match. Written to verification/oracle-results.md.`);
process.exit(failures ? 1 : 0);
