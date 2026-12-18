import { BlockList, isIP } from "node:net";

/**
 * Which web addresses the server may fetch on an administrator's behalf (Phase 15, "add a web page").
 *
 * Fetching an address a user typed is the classic SSRF hole: point it at http://127.0.0.1:4100/ or the cloud metadata
 * address 169.254.169.254 and the SERVER reads something only the server can reach. So the rule is "public internet only":
 *   - http/https on the standard ports (80, 443) only; no user:password@ in the address
 *   - the host must be a name that resolves to PUBLIC addresses (checked again at connection time, see web-fetch.ts, so a
 *     name that answers "public" to a check and "127.0.0.1" a moment later (DNS rebinding) still cannot get through)
 *   - literal IP addresses are checked here; odd spellings (http://2130706433/, http://0x7f.1/) are normalised by the URL parser first
 * This file is pure (no network): the API uses it to refuse a bad address immediately, the worker uses it before every request
 * and every redirect.
 */

const blocked = new BlockList();
const v4 = (net: string, bits: number) => blocked.addSubnet(net, bits, "ipv4");
const v6 = (net: string, bits: number) => blocked.addSubnet(net, bits, "ipv6");
// IPv4 special-purpose ranges (IANA): "this network", private, shared/CGNAT, loopback, link-local (cloud metadata lives here), protocol assignments,
// documentation, benchmarking, multicast, reserved and broadcast.
v4("0.0.0.0", 8); v4("10.0.0.0", 8); v4("100.64.0.0", 10); v4("127.0.0.0", 8); v4("169.254.0.0", 16); v4("172.16.0.0", 12);
v4("192.0.0.0", 24); v4("192.0.2.0", 24); v4("192.88.99.0", 24); v4("192.168.0.0", 16); v4("198.18.0.0", 15); v4("198.51.100.0", 24);
v4("203.0.113.0", 24); v4("224.0.0.0", 4); v4("240.0.0.0", 4);
// IPv6: unspecified, loopback, unique-local, link-local, multicast, documentation, and every range that EMBEDS an IPv4 address
// (IPv4-compatible, IPv4-mapped, NAT64, 6to4, Teredo), because those can be used to reach a private IPv4 address through the back door.
// NOTE: IPv4-mapped (::ffff:0:0/96) is NOT in this list on purpose: Node's BlockList treats every IPv4 address as a mapped one, so adding it
// would block the whole IPv4 internet. It is refused by the explicit check in isPublicAddress instead.
v6("::", 128); v6("::1", 128); v6("fc00::", 7); v6("fe80::", 10); v6("ff00::", 8); v6("2001:db8::", 32);
v6("::", 96); v6("64:ff9b::", 96); v6("64:ff9b:1::", 48); v6("2002::", 16); v6("2001::", 32); v6("100::", 64);

/** True only for an address on the public internet. Anything that is not a valid IP address is refused. */
export function isPublicAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "").split("%")[0]!; // [::1] and fe80::1%eth0 forms
  const family = isIP(bare);
  if (family === 0) return false;
  if (family === 6) {
    const canonical = new URL(`http://[${bare}]/`).hostname.slice(1, -1).toLowerCase(); // "::ffff:127.0.0.1" and "0:0:0:0:0:ffff:7f00:1" both become "::ffff:7f00:1"
    if (canonical.startsWith("::ffff:")) return false; // an IPv4 address in IPv6 clothing: never a normal public destination
  }
  return !blocked.check(bare, family === 4 ? "ipv4" : "ipv6");
}

export const WEB_PORTS = new Set(["", "80", "443"]);
const BAD_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".lan", ".home", ".corp", ".private", ".home.arpa", ".in-addr.arpa", ".ip6.arpa"];

export class UnsafeUrlError extends Error {
  constructor(message: string) { super(message); this.name = "UnsafeUrlError"; }
}

/** Parses and checks the part of the policy that needs no DNS. The message is written for the administrator. */
export function checkWebUrl(input: string, opts: { allowPort?: string } = {}): URL {
  let url: URL;
  try { url = new URL(input.trim()); } catch { throw new UnsafeUrlError("That does not look like a web address. It should start with https://"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new UnsafeUrlError("Only http:// and https:// addresses can be added.");
  if (url.username || url.password) throw new UnsafeUrlError("Remove the user name and password from the address; pages that need a login cannot be added.");
  if (!WEB_PORTS.has(url.port) && url.port !== opts.allowPort) throw new UnsafeUrlError("Only the standard web ports (80 and 443) can be used.");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) throw new UnsafeUrlError("That address has no website name.");
  const literal = host.replace(/^\[|\]$/g, "");
  if (isIP(literal) !== 0) {
    if (!isPublicAddress(literal)) throw new UnsafeUrlError("That address points to a private or internal network, so it cannot be added.");
  } else if (host === "localhost" || BAD_SUFFIXES.some((s) => host.endsWith(s)) || !host.includes(".")) {
    throw new UnsafeUrlError("That address points to a private or internal network, so it cannot be added.");
  }
  url.hash = ""; // fragments are never sent to a server
  return url;
}

/** The form stored and compared for duplicates: lower-case host, no fragment, no default port, no trailing "?". */
export function normaliseWebUrl(input: string): string {
  const url = checkWebUrl(input);
  if (url.pathname === "") url.pathname = "/";
  return url.toString().replace(/\?$/, "");
}
