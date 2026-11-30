import dns from "node:dns";

/**
 * LET THE ENVIRONMENT SAY WHERE DNS LIVES.  `DNS_SERVERS=1.1.1.1,8.8.8.8`
 *
 * NODE DOES NOT USE THE OPERATING SYSTEM'S RESOLVER. It bundles its own
 * (c-ares) and reads the adapter configuration itself, and on Windows that
 * reading fails in one specific, common case: when the only DNS server
 * advertised is an **IPv6 link-local** address such as `fe80::1`, which is
 * what a lot of home routers hand out. A link-local address is meaningless
 * without a scope id, c-ares cannot use it, and it falls back to its built-in
 * default of `127.0.0.1`. Nothing is listening there, so every hostname lookup
 * fails with ECONNREFUSED - refused rather than timed out, because localhost
 * answers immediately with "no".
 *
 * The symptom is confusing because it is specific to Node: `nslookup` resolves
 * the name perfectly, the browser works, and only Node cannot resolve
 * anything. The one-line check is
 *
 *   node -e "console.log(require('dns').getServers())"
 *
 * and a result of `[ '127.0.0.1' ]` is this problem. Setting the DNS server on
 * the adapter does not reliably fix it either: Windows can report 1.1.1.1
 * while c-ares still returns 127.0.0.1.
 *
 * `mongodb+srv://` makes it fatal rather than annoying. The connection string
 * carries ONE hostname and the driver must do an SRV lookup to discover the
 * replica set members, so a broken resolver means it never reaches Mongo at
 * all. Switching to a non-SRV string does NOT help - the explicit hosts it
 * lists still need A-record resolution.
 *
 * SO THIS IS AN ESCAPE HATCH, NOT A DEFAULT. Where DNS lives is not the
 * application's business, and the adapter is the right place to fix it. But
 * that needs admin rights, does not always take effect for c-ares, and is no
 * use inside a container or behind a VPN that breaks the same way. Unset, this
 * does nothing whatsoever.
 *
 * Exported as one function rather than copied into each entry point for the
 * same reason `clearedCashFilter()` is a single object: the server and five
 * scripts each open their own connection, and a rule spread over six call
 * sites is a rule that will be half-applied.
 */
export const applyDnsOverride = (): void => {
  const raw = process.env.DNS_SERVERS;
  if (!raw) return;

  const servers = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (!servers.length) return;

  try {
    dns.setServers(servers);
    console.log(`🔎 DNS resolver overridden: ${servers.join(", ")}`);
  } catch (err: any) {
    // Fail loudly and stop. A typo here would otherwise leave the default
    // resolver in place, and the failure would look exactly like the original
    // DNS problem - sending whoever reads the log back around the same loop.
    console.error(
      `❌ DNS_SERVERS is not a valid list of IP addresses: "${raw}"\n` +
        `   ${err?.message ?? err}\n` +
        `   Expected comma-separated IPv4 or IPv6 addresses, e.g. 1.1.1.1,8.8.8.8`,
    );
    process.exit(1);
  }
};
