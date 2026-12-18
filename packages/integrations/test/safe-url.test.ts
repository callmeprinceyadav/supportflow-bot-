import { describe, expect, it } from "vitest";
import { checkWebUrl, isPublicAddress, normaliseWebUrl, UnsafeUrlError } from "../src/net/safe-url.ts";

describe("isPublicAddress", () => {
  it.each(["93.184.216.34", "8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2a00:1450:4001:81b::200e"])("%s is public", (a) => expect(isPublicAddress(a)).toBe(true));
  it.each([
    "0.0.0.0", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.255.255.254", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.8", "192.0.2.1",
    "192.168.0.1", "198.18.0.1", "198.19.255.255", "198.51.100.7", "203.0.113.9", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%eth0", "ff02::1", "2001:db8::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:8.8.8.8", "0:0:0:0:0:ffff:7f00:1", "::7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::1", "2001:0:4136:e378::1", "[::1]",
    "", "not-an-ip", "1.2.3", "999.1.1.1", "localhost", "0x7f.0.0.1", "127.1",
  ])("%s is NOT public (private, special-purpose, embeds an IPv4 address, or not an address at all)", (a) => expect(isPublicAddress(a)).toBe(false));
  it("public IPv4 is not caught by the IPv6 rules (a past mistake: the mapped range blocked every IPv4 address)", () => {
    for (const a of ["1.0.0.1", "8.8.4.4", "93.184.216.34", "151.101.1.69", "185.199.108.153", "20.205.243.166"]) expect(isPublicAddress(a), a).toBe(true);
  });
  it("the edges of the private ranges are exact", () => {
    for (const a of ["172.15.255.255", "172.32.0.0", "100.63.255.255", "100.128.0.0", "198.17.255.255", "198.20.0.0", "169.253.255.255", "169.255.0.0", "11.0.0.0", "9.255.255.255"]) expect(isPublicAddress(a), a).toBe(true);
  });
});

describe("checkWebUrl", () => {
  it("accepts ordinary public addresses and strips the fragment", () => {
    expect(checkWebUrl("https://example.org/a?b=1#frag").toString()).toBe("https://example.org/a?b=1");
    expect(checkWebUrl("http://example.org").protocol).toBe("http:");
    expect(checkWebUrl("  https://example.org:443/x  ").port).toBe("");
    expect(checkWebUrl("https://93.184.216.34/").hostname).toBe("93.184.216.34");
  });
  it.each(["http://2130706433/", "http://0x7f000001/", "http://017700000001/", "http://127.1/", "http://0/", "http://[::ffff:7f00:1]/", "http://[0:0:0:0:0:0:0:1]/", "http://LOCALHOST/", "http://localhost./", "http://a.localhost/", "http://x.internal./"])("%s is the same as a private address however it is spelled", (u) => {
    expect(() => checkWebUrl(u)).toThrow(UnsafeUrlError);
  });
  it("only one test port can be exempted, and never a non-standard one by default", () => {
    expect(() => checkWebUrl("https://example.org:8080/")).toThrow(/standard web ports/);
    expect(checkWebUrl("https://example.org:8080/", { allowPort: "8080" }).port).toBe("8080");
    expect(() => checkWebUrl("https://example.org:8081/", { allowPort: "8080" })).toThrow(/standard web ports/);
  });
  it("normaliseWebUrl gives one spelling per page (for duplicate detection)", () => {
    expect(normaliseWebUrl("HTTPS://Example.ORG:443/a#x")).toBe("https://example.org/a");
    expect(normaliseWebUrl("https://example.org")).toBe("https://example.org/");
    expect(normaliseWebUrl("https://example.org/a?")).toBe("https://example.org/a");
    expect(normaliseWebUrl("https://example.org/a?b=1")).not.toBe(normaliseWebUrl("https://example.org/a?b=2"));
  });
});
