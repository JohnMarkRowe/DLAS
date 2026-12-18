// Page Worker: serves the static site, and proxies alert signups
// same-origin so browsers/extensions that block workers.dev
// cannot break the form. The alert service itself is unchanged.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/subscribe" && request.method === "POST") {
      const target = new Request("https://alerts.internal/subscribe", request);
      return env.ALERTS.fetch(target);
    }
    return env.ASSETS.fetch(request);
  },
};
