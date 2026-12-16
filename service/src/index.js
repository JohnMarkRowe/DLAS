// Diamond Lakes Area Skywarn — SPC Convective Outlook Email Alert Service
//
// Runs on Cloudflare Workers. On a cron schedule, fetches the SPC's public
// Day 1/2/3 categorical convective outlook GeoJSON, checks whether any of
// the six covered counties fall inside a risk polygon at or above the
// alert threshold, and emails every active subscriber when a new outlook
// issuance crosses that threshold.
//
// Endpoints:
//   POST /subscribe            { email: "you@example.com", consent: true }
//   GET  /unsubscribe?token=…  one-click unsubscribe link included in every email
//
// Scheduled: see wrangler.toml `[triggers] crons`.

const COUNTIES = [
  { name: "Garland", lon: -93.1275, lat: 34.5836 },
  { name: "Montgomery", lon: -93.65953, lat: 34.53879 },
  { name: "Hot Spring", lon: -92.95389, lat: 34.31861 },
  { name: "Pike", lon: -93.6575, lat: 34.16667 },
  { name: "Polk", lon: -94.24083, lat: 34.50194 },
  { name: "Clark", lon: -93.17621, lat: 34.05332 },
];

// SPC categorical outlook risk levels, in ascending order of severity.
const RISK_RANK = { TSTM: 1, MRGL: 2, SLGT: 3, ENH: 4, MDT: 5, HIGH: 6 };
const LABEL_NAMES = {
  MRGL: "Marginal Risk",
  SLGT: "Slight Risk",
  ENH: "Enhanced Risk",
  MDT: "Moderate Risk",
  HIGH: "High Risk",
};
const ALERT_THRESHOLD = RISK_RANK.MRGL; // Marginal or worse, per DLAS request
const OUTLOOK_DAYS = [1, 2, 3];

// ---------------------------------------------------------------------------
// Geometry: standard ray-casting point-in-polygon test on a county centroid.
// ---------------------------------------------------------------------------

function pointInRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersects =
      yi > lat !== yj > lat &&
      lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInGeometry(lon, lat, geometry) {
  if (!geometry) return false;
  if (geometry.type === "Polygon") {
    return pointInRing(lon, lat, geometry.coordinates[0]);
  }
  if (geometry.type === "MultiPolygon") {
    return geometry.coordinates.some((poly) => pointInRing(lon, lat, poly[0]));
  }
  return false;
}

// ---------------------------------------------------------------------------
// SPC outlook fetch + county matching
// ---------------------------------------------------------------------------

async function fetchOutlook(day) {
  const url = `https://www.spc.noaa.gov/products/outlook/day${day}otlk_cat.nolyr.geojson`;
  const res = await fetch(url, { cf: { cacheTtl: 0 } });
  if (!res.ok) throw new Error(`SPC day${day} outlook fetch failed: ${res.status}`);
  return res.json();
}

// Returns { [countyName]: { day, label, rank, issue } } — the highest-rank
// hit per county across all three outlook days.
async function checkOutlooks() {
  const hits = {};

  for (const day of OUTLOOK_DAYS) {
    let geo;
    try {
      geo = await fetchOutlook(day);
    } catch (err) {
      console.error(err.message);
      continue;
    }

    for (const feature of geo.features || []) {
      const label = feature.properties && feature.properties.LABEL;
      const issue = feature.properties && feature.properties.ISSUE;
      const rank = RISK_RANK[label];
      if (!rank || rank < ALERT_THRESHOLD) continue;

      for (const county of COUNTIES) {
        if (!pointInGeometry(county.lon, county.lat, feature.geometry)) continue;
        const existing = hits[county.name];
        if (!existing || rank > existing.rank) {
          hits[county.name] = { day, label, rank, issue };
        }
      }
    }
  }

  return hits;
}

// ---------------------------------------------------------------------------
// Resend (email)
// ---------------------------------------------------------------------------

async function sendEmail(env, to, subject, text) {
  const apiKey = String(env.RESEND_API_KEY || "").replace(/^\uFEFF+/, "").trim();
  if (!apiKey) {
    console.error("RESEND_API_KEY is not configured");
    return false;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.FROM_EMAIL, // e.g. "Diamond Lakes Area Skywarn <onboarding@resend.dev>"
      to: [to],
      subject,
      text,
    }),
  });

  if (!res.ok) {
    console.error(`Resend send to ${to} failed: ${res.status} ${await res.text()}`);
    return false;
  }
  return true;
}

function unsubscribeUrl(env, token) {
  return `${env.SELF_URL}/unsubscribe?token=${encodeURIComponent(token)}`;
}

// ---------------------------------------------------------------------------
// Email validation + tokens
// ---------------------------------------------------------------------------

function normalizeEmail(raw) {
  if (!raw) return null;
  const email = String(raw).trim().toLowerCase();
  // Simple, deliberately permissive RFC-5322-ish check — good enough to
  // reject obvious typos without rejecting valid-but-unusual addresses.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function newToken() {
  return crypto.randomUUID();
}

function confirmUrl(env, token) {
  return `${env.SELF_URL}/confirm?token=${encodeURIComponent(token)}`;
}

// Rate limits for /subscribe. Generous for a human signing up once,
// useless for a script subscribing a list of strangers.
const RATE_LIMITS = [
  { scope: "ip", max: 5, windowMs: 60 * 60 * 1000 },        // 5/hour/IP
  { scope: "email", max: 3, windowMs: 24 * 60 * 60 * 1000 }, // 3/day/address
];

async function hashIp(ip) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(ip || "unknown")
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Returns true if this attempt is within limits (and records it).
async function checkRateLimit(env, ipHash, email) {
  const now = Date.now();
  for (const { scope, max, windowMs } of RATE_LIMITS) {
    const key = scope === "ip" ? ipHash : email;
    const since = new Date(now - windowMs).toISOString();
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM subscribe_attempts WHERE scope = ? AND key = ? AND attempted_at >= ?"
    )
      .bind(scope, key, since)
      .first();
    if (row && row.n >= max) return false;
  }
  const ts = new Date(now).toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO subscribe_attempts (scope, key, attempted_at) VALUES ('ip', ?, ?)"
    ).bind(ipHash, ts),
    env.DB.prepare(
      "INSERT INTO subscribe_attempts (scope, key, attempted_at) VALUES ('email', ?, ?)"
    ).bind(email, ts),
    // Opportunistic cleanup so the table cannot grow without bound.
    env.DB.prepare("DELETE FROM subscribe_attempts WHERE attempted_at < ?").bind(
      new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString()
    ),
  ]);
  return true;
}

// ---------------------------------------------------------------------------
// Scheduled job
// ---------------------------------------------------------------------------

async function runOutlookCheck(env) {
  const hits = await checkOutlooks();
  const counties = Object.keys(hits);
  if (counties.length === 0) return;

  const newHits = [];
  for (const county of counties) {
    const info = hits[county];
    const already = await env.DB.prepare(
      "SELECT 1 FROM sent_alerts WHERE day_num = ? AND county = ? AND issue = ?"
    )
      .bind(info.day, county, info.issue || "")
      .first();

    if (already) continue;

    newHits.push({ county, ...info });
    await env.DB.prepare(
      "INSERT INTO sent_alerts (day_num, county, label, issue, sent_at) VALUES (?, ?, ?, ?, ?)"
    )
      .bind(info.day, county, info.label, info.issue || "", new Date().toISOString())
      .run();
  }

  if (newHits.length === 0) return;

  // Highest-severity hit first, then by day.
  newHits.sort((a, b) => b.rank - a.rank || a.day - b.day);

  const highest = LABEL_NAMES[newHits[0].label] || newHits[0].label;
  const lines = newHits.map(
    (h) => `${h.county} County: Day ${h.day} outlook — ${LABEL_NAMES[h.label] || h.label}`
  );
  const bodyIntro =
    `The Storm Prediction Center has posted a ${highest} or higher for part of the ` +
    `Diamond Lakes coverage area:\n\n${lines.join("\n")}\n\n` +
    `Full outlook: https://www.spc.noaa.gov/products/outlook/\n` +
    `This is an automated notice, not an official NWS warning — always follow official NWS guidance.\n`;

  const subs = await env.DB.prepare(
    "SELECT email, unsubscribe_token FROM subscribers WHERE status = 'active'"
  ).all();

  for (const row of subs.results) {
    const body = `${bodyIntro}\nUnsubscribe: ${unsubscribeUrl(env, row.unsubscribe_token)}\n`;
    await sendEmail(env, row.email, `Diamond Lakes Area Skywarn: SPC ${highest} issued`, body);
  }
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || env.ALLOWED_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const headers = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
  if (origin && allowedOrigins(env).includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function originAllowed(request, env) {
  const origin = request.headers.get("Origin");
  return !origin || allowedOrigins(env).includes(origin);
}

async function handleSubscribe(request, env) {
  const headers = { ...corsHeaders(request, env), "Content-Type": "application/json" };
  const ok = () => new Response(JSON.stringify({ ok: true }), { headers });

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid request body" }), {
      status: 400,
      headers,
    });
  }

  const email = normalizeEmail(body.email);
  if (!email) {
    return new Response(JSON.stringify({ error: "Enter a valid email address." }), {
      status: 400,
      headers,
    });
  }
  if (!body.consent) {
    return new Response(
      JSON.stringify({ error: "Consent to receive alert emails is required." }),
      { status: 400, headers }
    );
  }

  try {
    const ipHash = await hashIp(request.headers.get("CF-Connecting-IP"));
    if (!(await checkRateLimit(env, ipHash, email))) {
      return new Response(
        JSON.stringify({
          error: "Too many signup attempts. Please try again later.",
        }),
        { status: 429, headers }
      );
    }

    const existing = await env.DB.prepare(
      "SELECT status FROM subscribers WHERE email = ?"
    )
      .bind(email)
      .first();

    // Already subscribed: say nothing and send nothing. Re-emailing an
    // active address on every POST is exactly the abuse this prevents.
    if (existing && existing.status === "active") return ok();

    // Double opt-in: store as pending with a fresh confirm token. No
    // alerts go to a pending address; only the inbox owner clicking the
    // confirmation link activates it.
    const confirmToken = newToken();
    const expires = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    await env.DB.prepare(
      `INSERT INTO subscribers
         (email, unsubscribe_token, confirm_token, confirm_expires_at, created_at, status)
       VALUES (?, ?, ?, ?, ?, 'pending')
       ON CONFLICT(email) DO UPDATE SET
         status = 'pending',
         confirm_token = excluded.confirm_token,
         confirm_expires_at = excluded.confirm_expires_at`
    )
      .bind(email, newToken(), confirmToken, expires, new Date().toISOString())
      .run();

    const sent = await sendEmail(
      env,
      email,
      "Confirm your Diamond Lakes Area Skywarn alerts",
      "Someone (hopefully you) asked to subscribe this address to " +
        "Diamond Lakes Area Skywarn severe-weather email alerts.\n\n" +
        "Confirm here within 48 hours:\n" +
        `${confirmUrl(env, confirmToken)}\n\n` +
        "You'll then get an email whenever the Storm Prediction Center " +
        "posts a Marginal risk or higher on the Day 1-3 convective " +
        "outlook for Garland, Montgomery, Hot Spring, Pike, Polk, or Clark " +
        "County, AR.\n\n" +
        "If you didn't ask for this, ignore this email — you will not " +
        "be subscribed and no alerts will be sent. This is a volunteer " +
        "service, not an official NWS product."
    );
    if (!sent) {
      return new Response(
        JSON.stringify({ error: "The confirmation email could not be sent. Please try again." }),
        { status: 502, headers }
      );
    }
    return ok();
  } catch (err) {
    console.error(err);
    return new Response(JSON.stringify({ error: "Server error, try again." }), {
      status: 500,
      headers,
    });
  }
}

async function handleConfirm(request, env) {
  const token = new URL(request.url).searchParams.get("token");
  const html = (message) =>
    new Response(
      `<!doctype html><meta charset="utf-8"><title>Diamond Lakes Area Skywarn</title>` +
        `<body style="font-family:sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;">` +
        `<p>${message}</p></body>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } }
    );

  if (!token) return html("Missing confirmation token.");

  const row = await env.DB.prepare(
    "SELECT email, status, confirm_expires_at FROM subscribers WHERE confirm_token = ?"
  )
    .bind(token)
    .first();

  if (!row) {
    return html(
      "That confirmation link is not valid. It may already have been used — " +
        "if you are receiving alerts, you are subscribed."
    );
  }
  if (row.status === "active") {
    return html("You're already subscribed to Diamond Lakes Area Skywarn alerts.");
  }
  if (row.confirm_expires_at && row.confirm_expires_at < new Date().toISOString()) {
    return html(
      "That confirmation link has expired. Please sign up again on the " +
        "Diamond Lakes Area Skywarn page and use the fresh link."
    );
  }

  await env.DB.prepare(
    "UPDATE subscribers SET status = 'active', confirm_token = NULL, confirm_expires_at = NULL WHERE confirm_token = ?"
  )
    .bind(token)
    .run();

  return html(
    "You're subscribed to Diamond Lakes Area Skywarn alerts. Every alert " +
      "email includes a one-click unsubscribe link."
  );
}

async function handleUnsubscribe(request, env) {
  const token = new URL(request.url).searchParams.get("token");
  const html = (message) =>
    new Response(
      `<!doctype html><meta charset="utf-8"><title>Diamond Lakes Area Skywarn</title>` +
        `<body style="font-family:sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;">` +
        `<p>${message}</p></body>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } }
    );

  if (!token) return html("Missing unsubscribe token.");

  await env.DB.prepare("UPDATE subscribers SET status = 'unsubscribed' WHERE unsubscribe_token = ?")
    .bind(token)
    .run();

  return html("You've been unsubscribed from Diamond Lakes Area Skywarn alerts.");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      if (!originAllowed(request, env)) {
        return new Response(null, { status: 403, headers: corsHeaders(request, env) });
      }
      return new Response(null, { headers: corsHeaders(request, env) });
    }
    if (url.pathname === "/subscribe" && request.method === "POST") {
      if (!originAllowed(request, env)) {
        return new Response(JSON.stringify({ error: "Origin not allowed." }), {
          status: 403,
          headers: { ...corsHeaders(request, env), "Content-Type": "application/json" },
        });
      }
      return handleSubscribe(request, env);
    }
    if (url.pathname === "/confirm" && request.method === "GET") {
      return handleConfirm(request, env);
    }
    if (url.pathname === "/unsubscribe" && request.method === "GET") {
      return handleUnsubscribe(request, env);
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runOutlookCheck(env));
  },
};
