// Page Worker: serves the static site, and proxies alert signup,
// confirmation, and unsubscribe same-origin so browsers/extensions
// that block workers.dev cannot break them. The alert service
// itself is unchanged; its SELF_URL points at this domain so the
// links in its emails land here.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/subscribe" && request.method === "POST") {
      // Normalize Origin: visitors arriving over plain http (e.g. a
      // bare-domain link from Facebook) send an http Origin, which
      // the alert service's exact-origin allowlist rejects with
      // "Origin not allowed." This endpoint is same-origin only, so
      // present the canonical https origin for this host.
      const headers = new Headers(request.headers);
      const host =
        url.hostname === "www.diamondlakesareaskywarn.org"
          ? "www.diamondlakesareaskywarn.org"
          : "diamondlakesareaskywarn.org";
      headers.set("Origin", "https://" + host);
      const target = new Request("https://alerts.internal/subscribe", {
        method: "POST",
        headers,
        body: request.body,
      });
      return env.ALERTS.fetch(target);
    }
    if (
      (url.pathname === "/confirm" || url.pathname === "/unsubscribe") &&
      request.method === "GET"
    ) {
      const target = new Request(
        "https://alerts.internal" + url.pathname + url.search,
        request
      );
      return env.ALERTS.fetch(target);
    }
    return env.ASSETS.fetch(request);
  },
};
