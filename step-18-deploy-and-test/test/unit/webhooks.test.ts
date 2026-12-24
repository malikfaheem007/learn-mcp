import { describe, expect, it } from "vitest";
import { checkCallbackUrl, checkHostAddresses, decodeSecret, isPublicIPv4, isPublicIPv6, signatureHeader } from "../../src/webhooks";

// The webhook guard (SECURITY.md, risk 4: server-side request forgery). A
// callback URL is chosen by whoever subscribes, so each rule that keeps the
// server from calling into a private network is checked here on its own.

describe("checkCallbackUrl", () => {
  it.each([
    ["https://hooks.example-shop.com/stockroom"],
    ["https://api.partner.io/webhooks/orders?team=7"],
  ])("accepts a public https URL: %s", (raw) => {
    expect(checkCallbackUrl(raw).ok).toBe(true);
  });

  it.each([
    ["http://hooks.example-shop.com/x", "https"],
    ["https://user:pass@hooks.example-shop.com/x", "user name or password"],
    ["https://hooks.example-shop.com:8443/x", "default https port"],
    ["https://127.0.0.1/x", "host name, not an IP address"],
    ["https://169.254.169.254/latest/meta-data", "host name, not an IP address"],
    ["https://[::1]/x", "host name, not an IP address"],
    ["https://0x7f000001/x", "host name, not an IP address"],
    ["https://localhost/x", "public internet name"],
    ["https://metadata.internal/x", "public internet name"],
    ["https://printer.local/x", "public internet name"],
    ["https://intranet/x", "public internet name"],
    ["not a url", "not a valid URL"],
  ])("refuses %s (%s)", (raw, why) => {
    const result = checkCallbackUrl(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(why);
  });

  it("refuses a URL longer than 2048 characters", () => {
    expect(checkCallbackUrl(`https://hooks.example-shop.com/${"a".repeat(2050)}`).ok).toBe(false);
  });

  it("drops the fragment, which is never sent", () => {
    const result = checkCallbackUrl("https://hooks.example-shop.com/x#part");
    expect(result.ok && result.url.toString()).toBe("https://hooks.example-shop.com/x");
  });
});

describe("isPublicIPv4", () => {
  it.each(["1.1.1.1", "8.8.8.8", "104.16.0.1"])("accepts %s", (ip) => expect(isPublicIPv4(ip)).toBe(true));

  it.each([
    ["0.0.0.0", "this network"],
    ["10.1.2.3", "private"],
    ["127.0.0.1", "loopback"],
    ["100.64.0.1", "carrier NAT"],
    ["169.254.169.254", "link-local: cloud metadata"],
    ["172.16.0.1", "private"],
    ["172.31.255.255", "private"],
    ["192.168.1.1", "private"],
    ["192.0.2.1", "documentation"],
    ["198.18.0.1", "benchmarking"],
    ["224.0.0.1", "multicast"],
    ["255.255.255.255", "broadcast"],
    ["1.2.3", "not four parts"],
    ["1.2.3.256", "a part over 255"],
  ])("refuses %s (%s)", (ip) => expect(isPublicIPv4(ip)).toBe(false));

  it("accepts the addresses just outside a private range", () => {
    expect(isPublicIPv4("172.15.255.255")).toBe(true);
    expect(isPublicIPv4("172.32.0.1")).toBe(true);
    expect(isPublicIPv4("100.63.255.255")).toBe(true);
  });
});

describe("isPublicIPv6", () => {
  it.each(["2606:4700:4700::1111", "2a00:1450:4001:80b::200e"])("accepts %s", (ip) => expect(isPublicIPv6(ip)).toBe(true));

  it.each([
    ["::1", "loopback"],
    ["fe80::1", "link-local"],
    ["fd00::1", "unique local"],
    ["ff02::1", "multicast"],
    ["::ffff:10.0.0.1", "IPv4-mapped"],
    ["2001:db8::1", "documentation"],
    ["2002:c0a8:101::1", "6to4"],
    ["2001:0:4136::1", "Teredo"],
    ["1:2:3", "not an address"],
    ["1::2::3", "two ::"],
  ])("refuses %s (%s)", (ip) => expect(isPublicIPv6(ip)).toBe(false));
});

describe("checkHostAddresses", () => {
  // A stand-in for DNS over HTTPS: the answers each record type gets.
  const dns = (answers: Record<string, { type: number; data: string }[]>, status = 0) =>
    (async (url: string) => {
      const type = new URL(url).searchParams.get("type")!;
      return Response.json({ Status: status, Answer: answers[type] ?? [] });
    }) as unknown as typeof fetch;

  it("accepts a name whose every address is public", async () => {
    expect(await checkHostAddresses("hooks.example-shop.com", dns({ A: [{ type: 1, data: "1.1.1.1" }] }))).toEqual({ ok: true });
  });

  it("refuses a name with ANY private address among public ones", async () => {
    const result = await checkHostAddresses(
      "hooks.example-shop.com",
      dns({ A: [{ type: 1, data: "1.1.1.1" }, { type: 1, data: "10.0.0.5" }] }),
    );
    expect(result).toMatchObject({ ok: false, retry: false });
  });

  it("refuses a private IPv6 answer", async () => {
    const result = await checkHostAddresses("hooks.example-shop.com", dns({ AAAA: [{ type: 28, data: "fd00::1" }] }));
    expect(result).toMatchObject({ ok: false, retry: false });
  });

  it("refuses a name that doesn't exist, without retrying", async () => {
    expect(await checkHostAddresses("nope.example-shop.com", dns({}, 3))).toMatchObject({ ok: false, retry: false });
  });

  it("refuses a name with no address", async () => {
    expect(await checkHostAddresses("empty.example-shop.com", dns({}))).toMatchObject({ ok: false, retry: false });
  });

  it("asks to retry later when the lookup itself fails", async () => {
    const down = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(await checkHostAddresses("hooks.example-shop.com", down)).toMatchObject({ ok: false, retry: true });
  });
});

describe("webhook secrets and signatures", () => {
  // 32 bytes, base64: a Standard Webhooks secret.
  const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
  const OTHER = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))}`;

  it("decodes a whsec_ secret of 24 to 64 bytes", () => {
    expect(decodeSecret(SECRET)?.length).toBe(32);
  });

  it.each([
    ["no prefix", btoa("x".repeat(32))],
    ["too short", `whsec_${btoa("x".repeat(10))}`],
    ["too long", `whsec_${btoa("x".repeat(65))}`],
    ["not base64", "whsec_***"],
  ])("refuses a secret: %s", (_why, secret) => {
    expect(decodeSecret(secret)).toBeNull();
  });

  it("signs id.timestamp.body with HMAC-SHA256, as a receiver can check", async () => {
    const header = await signatureHeader([SECRET], "msg_1", 1_700_000_000, '{"a":1}');
    expect(header).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
    const key = await crypto.subtle.importKey("raw", decodeSecret(SECRET)!, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const signature = Uint8Array.from(atob(header.slice(3)), (c) => c.charCodeAt(0));
    const ok = await crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode('msg_1.1700000000.{"a":1}'));
    expect(ok).toBe(true);
  });

  it("gives a different signature for a changed body", async () => {
    const a = await signatureHeader([SECRET], "msg_1", 1, "body");
    const b = await signatureHeader([SECRET], "msg_1", 1, "body!");
    expect(a).not.toBe(b);
  });

  it("signs with both secrets while a client rotates its secret", async () => {
    const header = await signatureHeader([SECRET, OTHER], "msg_1", 1, "body");
    expect(header.split(" ")).toHaveLength(2);
  });

  it("refuses to sign with a stored secret that isn't a whsec_ secret", async () => {
    await expect(signatureHeader(["plain-text"], "msg_1", 1, "body")).rejects.toThrow();
  });
});
