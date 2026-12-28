// Webhook delivery (step 15): checking a callback URL, signing a body and
// POSTing it, for events/subscribe (the verification challenge) and for the
// delivery consumer (src/event-consumer.ts).
//
// A callback URL is chosen by whoever subscribes, so it is attacker-chosen
// input: the server must never be talked into calling something inside a
// network (server-side request forgery, SSRF). We check it ourselves instead
// of relying on Cloudflare to block internal addresses:
//   1. the URL: https only, the default port, no user name or password, a
//      host NAME (not an IP address), and not a local-only name such as
//      localhost or *.internal;
//   2. the address: the name is looked up (DNS over HTTPS) and EVERY address
//      it gives must be public, by the IANA special-purpose registries;
//   3. the request: redirects are never followed, because a redirect could
//      point at an internal address after we have checked the first one.
// Steps 1 and 2 run again before every POST, not only when subscribing,
// because a name can be pointed somewhere else later.
//
// The one gap: the Workers fetch() looks the name up again itself, and we
// can't make it connect to the address we checked, so a name that changes
// its answer within those milliseconds (DNS rebinding) is only stopped by
// Cloudflare's own refusal to reach private networks. NOTES.md says so.

// --------------------------------------------------------------- the URL

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".lan", ".home.arpa", ".corp", ".test", ".invalid", ".example"];

// Checks a callback URL's shape. Returns the URL, or why it is refused, in
// words the client can act on.
export function checkCallbackUrl(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  if (raw.length > 2048) return { ok: false, reason: "The callback URL is longer than 2048 characters." };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "The callback URL is not a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "The callback URL must use https." };
  if (url.username || url.password) return { ok: false, reason: "The callback URL must not contain a user name or password." };
  if (url.port !== "") return { ok: false, reason: "The callback URL must use the default https port (443)." };
  const host = url.hostname.toLowerCase();
  // IPv4 literals, and IPv6 ones, which URL shows in brackets.
  if (/^[\d.]+$/.test(host) || host.startsWith("[") || /^0x/i.test(host)) {
    return { ok: false, reason: "The callback URL must use a host name, not an IP address." };
  }
  if (!host.includes(".") || host === "localhost" || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, reason: "The callback URL's host must be a public internet name." };
  }
  // A fragment is never sent to a server, so it can't matter; drop it so it
  // can't make two URLs look different.
  url.hash = "";
  return { ok: true, url };
}

// ----------------------------------------------------------- the address

// Whether an IPv4 address is globally reachable: not in any range the IANA
// IPv4 special-purpose registry marks as local, private, shared, reserved or
// for documentation, and not multicast.
export function isPublicIPv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return false;
  const [a, b, c] = parts.map(Number) as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false; // "this network", private, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // shared address space (carrier NAT)
  if (a === 169 && b === 254) return false; // link-local, which includes cloud metadata services
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF protocol assignments, documentation
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // documentation
  if (a === 203 && b === 0 && c === 113) return false; // documentation
  if (a >= 224) return false; // multicast, reserved and broadcast
  return true;
}

// The eight 16-bit groups of an IPv6 address, or null if it isn't one.
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  // An IPv4 address written at the end (::ffff:10.0.0.1) becomes two groups.
  const v4 = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const p = v4[2]!.split(".").map(Number);
    if (p.length !== 4 || p.some((n) => n > 255)) return null;
    text = `${v4[1]}${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

// Whether an IPv6 address is globally reachable: global unicast (2000::/3)
// outside the registry's special ranges. An address that carries an IPv4 one
// (mapped, NAT64, 6to4) is refused rather than unpacked: a callback has no
// reason to use one.
export function isPublicIPv6(address: string): boolean {
  const g = ipv6Groups(address);
  if (!g) return false;
  const [a, b] = g as [number, number];
  if ((a & 0xe000) !== 0x2000) return false; // not global unicast: loopback, ULA fc00::/7, link-local fe80::/10, multicast, mapped ::ffff:0:0/96 ...
  if (a === 0x2001 && b < 0x0200) return false; // 2001::/23, IETF protocol assignments (Teredo and others)
  if (a === 0x2001 && b === 0x0db8) return false; // documentation
  if (a === 0x2002) return false; // 6to4
  if (a === 0x3fff && b < 0x1000) return false; // documentation (3fff::/20)
  return true;
}

export type AddressCheck = { ok: true } | { ok: false; reason: string; retry: boolean };

type DnsAnswer = { type: number; data: string };

// Looks a host name up over DNS over HTTPS (Cloudflare's resolver) and checks
// every A and AAAA answer. A name with no address, or with ANY non-public
// one, is refused. If the lookup itself fails, the caller may try again later.
export async function checkHostAddresses(host: string, fetcher: typeof fetch = fetch): Promise<AddressCheck> {
  const addresses: DnsAnswer[] = [];
  for (const type of ["A", "AAAA"]) {
    let answer: { Status?: number; Answer?: DnsAnswer[] };
    try {
      const response = await fetcher(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return { ok: false, reason: "The callback URL's host could not be looked up just now.", retry: true };
      answer = await response.json();
    } catch {
      return { ok: false, reason: "The callback URL's host could not be looked up just now.", retry: true };
    }
    // 3 is NXDOMAIN: the name doesn't exist.
    if (answer.Status === 3) return { ok: false, reason: "The callback URL's host name does not exist.", retry: false };
    if (answer.Status !== 0) return { ok: false, reason: "The callback URL's host could not be looked up just now.", retry: true };
    // Type 1 is A, 28 is AAAA. CNAME answers (5) are the steps on the way.
    addresses.push(...(answer.Answer ?? []).filter((a) => a.type === 1 || a.type === 28));
  }
  if (addresses.length === 0) return { ok: false, reason: "The callback URL's host has no address.", retry: false };
  const blocked = addresses.some((a) => (a.type === 1 ? !isPublicIPv4(a.data) : !isPublicIPv6(a.data)));
  if (blocked) return { ok: false, reason: "The callback URL's host points at a private or local address.", retry: false };
  return { ok: true };
}

// ------------------------------------------------------------- signing

// A Standard Webhooks secret: "whsec_" and the base64 of 24 to 64 random
// bytes, chosen by the client. Returns the bytes, or null if it isn't one.
export function decodeSecret(secret: string): Uint8Array | null {
  const match = secret.match(/^whsec_([A-Za-z0-9+/]+={0,2})$/);
  if (!match || match[1]!.length % 4 !== 0) return null;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
}

const base64 = (bytes: ArrayBuffer): string => btoa(String.fromCharCode(...new Uint8Array(bytes)));

// The webhook-signature header: "v1,<base64 HMAC-SHA256(secret, id.timestamp.body)>"
// for each secret, separated by spaces. Two secrets while a client rotates
// its secret, so a receiver that still has either can check the delivery.
export async function signatureHeader(secrets: string[], messageId: string, timestamp: number, body: string): Promise<string> {
  const signed = new TextEncoder().encode(`${messageId}.${timestamp}.${body}`);
  const signatures = await Promise.all(
    secrets.map(async (secret) => {
      const bytes = decodeSecret(secret);
      if (!bytes) throw new Error("A stored webhook secret is not a whsec_ secret");
      const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      return `v1,${base64(await crypto.subtle.sign("HMAC", key, signed))}`;
    }),
  );
  return signatures.join(" ");
}

// --------------------------------------------------------------- POSTing

// Why a delivery failed: the categories the Events specification allows, and
// nothing from the endpoint itself (not its body, headers or status line), so
// a subscriber can't use our server to read another site's answers.
export type DeliveryError = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

export type PostResult =
  | { ok: true; body: string }
  // retry: whether trying the same POST again later could work. blocked: the
  // URL or its address was refused by our checks.
  | { ok: false; error: DeliveryError; retry: boolean; blocked?: string };

// How long an endpoint has to answer, and how much of its answer we read.
const POST_TIMEOUT_MS = 5_000;
const MAX_ANSWER_BYTES = 4_096;

export type PostOptions = {
  url: string;
  subscriptionId: string;
  // webhook-id: the event's ID for an event, msg_<type>_<random> otherwise.
  messageId: string;
  secrets: string[];
  body: string;
  // Read the answer's body (the verification challenge needs it).
  readAnswer?: boolean;
  fetcher?: typeof fetch;
  // A cache of address checks for this run, so one host is looked up once.
  addressChecks?: Map<string, Promise<AddressCheck>>;
};

// Checks the URL and its addresses, then POSTs the signed body once, without
// following redirects.
export async function postSigned(options: PostOptions): Promise<PostResult> {
  const fetcher = options.fetcher ?? fetch;
  const shape = checkCallbackUrl(options.url);
  if (!shape.ok) return { ok: false, error: "connection_refused", retry: false, blocked: shape.reason };
  const host = shape.url.hostname;
  const cache = options.addressChecks ?? new Map<string, Promise<AddressCheck>>();
  if (!cache.has(host)) cache.set(host, checkHostAddresses(host, fetcher));
  const address = await cache.get(host)!;
  if (!address.ok) return { ok: false, error: "connection_refused", retry: address.retry, blocked: address.reason };

  // A fresh timestamp and signature on every try, so a retry isn't refused
  // by the receiver as too old.
  const timestamp = Math.floor(Date.now() / 1000);
  let response: Response;
  try {
    response = await fetcher(shape.url.toString(), {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": options.messageId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signatureHeader(options.secrets, options.messageId, timestamp, options.body),
        "X-MCP-Subscription-Id": options.subscriptionId,
      },
      body: options.body,
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return { ok: false, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "connection_refused", retry: true };
  }
  if (response.status >= 200 && response.status < 300) {
    if (!options.readAnswer) {
      await response.body?.cancel();
      return { ok: true, body: "" };
    }
    return { ok: true, body: await readCapped(response) };
  }
  await response.body?.cancel();
  // 410 Gone and 413 Payload Too Large mean "don't send this again". A
  // redirect (3xx) is refused, not followed, and counted with the 4xx.
  const retry = response.status !== 410 && response.status !== 413;
  return { ok: false, error: response.status >= 500 ? "http_5xx" : "http_4xx", retry };
}

// At most MAX_ANSWER_BYTES of an answer, so a huge one can't tie us up.
async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < MAX_ANSWER_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => undefined);
  const all = new Uint8Array(Math.min(size, MAX_ANSWER_BYTES));
  let at = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, all.length - at);
    all.set(part, at);
    at += part.length;
  }
  return new TextDecoder().decode(all);
}

// A random message ID for a control envelope: msg_<type>_<32 hex>.
export function controlMessageId(type: "verification" | "terminated" | "gap"): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `msg_${type}_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// ---------------------------------------------------------- verification

// Before the first delivery to a URL, the endpoint must show it wants our
// deliveries: we POST it a single-use challenge, signed with the client's
// secret, and it must echo the challenge back. Without this, anyone could
// subscribe someone else's URL and flood it.
export async function verifyEndpoint(
  options: Pick<PostOptions, "url" | "subscriptionId" | "secrets" | "fetcher" | "addressChecks">,
): Promise<{ ok: true } | { ok: false; error: DeliveryError; blocked?: string }> {
  const challenge = base64(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const result = await postSigned({
    ...options,
    messageId: controlMessageId("verification"),
    body: JSON.stringify({ type: "verification", challenge }),
    readAnswer: true,
  });
  if (!result.ok) return { ok: false, error: result.error, ...(result.blocked && { blocked: result.blocked }) };
  let echoed: unknown;
  try {
    echoed = (JSON.parse(result.body) as { challenge?: unknown }).challenge;
  } catch {
    return { ok: false, error: "challenge_failed" };
  }
  // Compared in constant time, so the answer's timing gives nothing away.
  const expected = new TextEncoder().encode(challenge);
  const given = new TextEncoder().encode(typeof echoed === "string" ? echoed : "");
  const same = given.byteLength === expected.byteLength && crypto.subtle.timingSafeEqual(given, expected);
  return same ? { ok: true } : { ok: false, error: "challenge_failed" };
}
