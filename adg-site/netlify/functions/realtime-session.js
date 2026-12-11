/* Netlify Function: POST /.netlify/functions/realtime-session
   Asset Data Group — mints a short-lived ephemeral token for an OpenAI Realtime
   (voice) session, so the browser can open a WebRTC connection directly to OpenAI
   WITHOUT ever seeing the standard API key. The full session (instructions,
   transcription, tools) is configured by the browser via a session.update event
   over the data channel after connecting; this endpoint only establishes the
   session and returns the ephemeral value + expiry.

   Realtime is an OpenAI-native product, so this always targets api.openai.com
   (not OPENAI_BASE_URL, which may be a compatible proxy). 503 when no key is set;
   the response status is surfaced so a diagnostic call reveals whether the key has
   Realtime access. */

const API_KEY = process.env.OPENAI_API_KEY || "";
const MODEL = process.env.REALTIME_MODEL || "gpt-realtime-2.1";
const VOICE = process.env.REALTIME_VOICE || "marin";
const TIMEOUT_MS = Number(process.env.REALTIME_TIMEOUT_MS || 10000);

const { limited, tooMany } = require("../../lib/rate-limit");

const cors = {
  "Access-Control-Allow-Origin": process.env.ALLOWED_ORIGIN || "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store",
};

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: cors, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers: cors, body: JSON.stringify({ error: "Method not allowed" }) };

  const rl = await limited(event, "realtime-session", 15, 600);
  if (rl.over) return tooMany(cors, rl.retryAfter);

  if (!API_KEY) {
    return { statusCode: 503, headers: { ...cors, "Content-Type": "application/json" }, body: JSON.stringify({ error: "Voice is offline right now.", configured: false }) };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ session: { type: "realtime", model: MODEL, audio: { output: { voice: VOICE } } } }),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Surface the upstream status so we can tell "no realtime access" (401/403/404)
      // apart from a transient error, without leaking the key or full body.
      const detail = (data && (data.error && (data.error.message || data.error.code))) || "";
      console.error("realtime-session upstream:", res.status, String(detail).slice(0, 160));
      return { statusCode: 502, headers: { ...cors, "Content-Type": "application/json" }, body: JSON.stringify({ error: "Could not start a voice session.", upstreamStatus: res.status, detail: String(detail).slice(0, 200) }) };
    }
    // Return only what the browser needs: the ephemeral value + expiry + model.
    return {
      statusCode: 200,
      headers: { ...cors, "Content-Type": "application/json" },
      body: JSON.stringify({ value: data.value, expires_at: data.expires_at, model: MODEL, voice: VOICE }),
    };
  } catch (e) {
    const aborted = e.name === "AbortError";
    console.error("realtime-session error:", aborted ? "timeout" : e.message);
    return { statusCode: aborted ? 504 : 500, headers: { ...cors, "Content-Type": "application/json" }, body: JSON.stringify({ error: "Voice is unavailable right now." }) };
  }
};
