/* Netlify Function: POST /.netlify/functions/realtime-finalize
   Asset Data Group — persistence for the voice (Realtime) intake assistant.
   Two modes:
     { type:"lead", sessionId, lead, transcript, durationSec }
        -> submits the lead through adg-leads (email + CRM) and stores a transcript
           snapshot. Called mid-call when the model captures the lead, so a lead is
           never lost even if the caller closes the tab afterwards.
     { type:"recording", sessionId, transcript, audioBase64, mime, durationSec }
        -> stores the final transcript and (best-effort) the call recording in Blobs.
   Audio is stored only when small enough to arrive within the function body limit;
   the transcript is always kept. */

const { submitLead } = require("../../lib/adg-leads");
const { getStore } = require("@netlify/blobs");
const { connectLambda } = require("@netlify/blobs");
const { limited, tooMany } = require("../../lib/rate-limit");

const STORE = "adg-voice";
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_AUDIO_B64 = Number(process.env.VOICE_MAX_AUDIO_B64 || 4_600_000); // ~3.4MB binary

const cors = {
  "Access-Control-Allow-Origin": process.env.ALLOWED_ORIGIN || "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function store() {
  const siteID = process.env.NETLIFY_BLOBS_SITE_ID || process.env.BLOBS_SITE_ID;
  const token = process.env.NETLIFY_BLOBS_TOKEN || process.env.BLOBS_TOKEN;
  return siteID && token ? getStore({ name: STORE, siteID, token }) : getStore(STORE);
}
async function readLead(sid) { try { return await store().get(`${sid}/lead.json`, { type: "json" }); } catch (e) { return null; } }
async function writeLead(sid, rec) { try { await store().setJSON(`${sid}/lead.json`, rec); } catch (e) { console.error("lead store:", e.message); } }

/* Cloudflare Turnstile bot check. Dormant (returns true) until TURNSTILE_SECRET is set. */
async function verifyTurnstile(token, ip) {
  const secret = process.env.TURNSTILE_SECRET;
  if (!secret) return true;
  if (!token) return false;
  try {
    const form = new URLSearchParams();
    form.append("secret", secret);
    form.append("response", String(token).slice(0, 4096));
    if (ip) form.append("remoteip", ip);
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const d = await r.json();
    return !!(d && d.success);
  } catch (e) { console.error("turnstile verify:", e.message); return false; }
}
function slug(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48); }
function clip(s, n) { return String(s == null ? "" : s).trim().slice(0, n || 2000); }

/* Render a [{role,text}] transcript into readable plain text. */
function transcriptText(t) {
  if (!Array.isArray(t)) return "";
  return t.filter((m) => m && m.text).slice(0, 400)
    .map((m) => (m.role === "assistant" ? "Assistant: " : "Caller: ") + clip(m.text, 1000))
    .join("\n").slice(0, 24000);
}

exports.handler = async (event) => {
  try { connectLambda(event); } catch (e) { /* auto-context fallback */ }
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: cors, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers: cors, body: JSON.stringify({ error: "Method not allowed" }) };

  const rl = await limited(event, "realtime-finalize", 20, 600);
  if (rl.over) return tooMany(cors, rl.retryAfter);

  let body = {};
  try { body = JSON.parse(event.body || "{}"); } catch (e) { /* ignore */ }

  const sessionId = slug(body.sessionId) || ("voice-" + Date.now().toString(36));
  const tText = transcriptText(body.transcript);
  const dur = Math.max(0, Math.min(Number(body.durationSec) || 0, 86400));

  try {
    // Lobby "Join now": save the caller's contact up front so a no-show is still a
    // lead. No email yet — the single notification is sent when the call is
    // qualified (type:"lead") or, failing that, when it ends (type:"recording").
    if (body.type === "prejoin") {
      const lead = body.lead || {};
      const name = clip(lead.name, 120);
      const email = clip(lead.email, 160);
      const phone = clip(lead.phone, 60);
      if (!name || !EMAIL_RE.test(email) || !phone) {
        return { statusCode: 400, headers: { ...cors, "Content-Type": "application/json" }, body: JSON.stringify({ error: "A name, valid email, and phone number are required." }) };
      }
      const ip = String((event.headers && (event.headers["x-nf-client-connection-ip"] || event.headers["client-ip"])) || "").split(",")[0].trim();
      if (!(await verifyTurnstile(body.turnstileToken, ip))) {
        return { statusCode: 403, headers: { ...cors, "Content-Type": "application/json" }, body: JSON.stringify({ error: "Bot check failed. Please complete the verification and try again." }) };
      }
      await writeLead(sessionId, {
        sessionId, name, email, phone,
        company: clip(lead.company, 160), comments: clip(lead.comments, 1000),
        joinedAt: new Date().toISOString(), submitted: false,
      });
      return { statusCode: 200, headers: { ...cors, "Content-Type": "application/json" }, body: JSON.stringify({ ok: true, sessionId }) };
    }

    if (body.type === "lead") {
      const stored = (await readLead(sessionId)) || {};
      const lead = body.lead || {};
      // Prefer what the model captured, fall back to the contact given in the lobby.
      const name = clip(lead.name, 120) || clip(stored.name, 120);
      const email = clip(lead.email, 160) || clip(stored.email, 160);
      const phone = clip(lead.phone, 60) || clip(stored.phone, 60);
      if (!name || !EMAIL_RE.test(email)) {
        return { statusCode: 400, headers: { ...cors, "Content-Type": "application/json" }, body: JSON.stringify({ error: "A name and valid email are required." }) };
      }
      // Store the transcript snapshot (best-effort).
      try { await store().setJSON(`${sessionId}/transcript.json`, { sessionId, durationSec: dur, transcript: body.transcript || [], at: new Date().toISOString() }); } catch (e) { console.error("voice transcript store:", e.message); }
      // Mark this session's lead as submitted so the end-of-call fallback does not resend.
      await writeLead(sessionId, { ...stored, sessionId, name, email, phone, submitted: true, qualifiedAt: new Date().toISOString() });

      const res = await submitLead({
        type: "voice-intake",
        source: "AI voice assistant — call qualified",
        name, email,
        company: clip(lead.company, 160) || clip(stored.company, 160),
        Phone: phone,
        "Joined lobby": clip(stored.comments, 1000),
        Industry: clip(lead.industry, 300),
        "Data types": clip(lead.dataTypes, 600),
        "Volume / history": clip(lead.volume, 300),
        "Owns rights to license": clip(lead.ownsRights, 200),
        "Personal / regulated data": clip(lead.regulated, 300),
        "Government / municipal / utility": clip(lead.sector, 200),
        Timeline: clip(lead.timeline, 300),
        Notes: clip(lead.notes, 1000),
        "Call length (s)": String(dur),
        "Voice session": sessionId,
        "Voice transcript": tText,
      });
      return { statusCode: res.status, headers: { ...cors, "Content-Type": "application/json" }, body: JSON.stringify({ ok: res.status === 200, sessionId }) };
    }

    if (body.type === "recording") {
      let audioStored = false, audioSkipped = null;
      // Always (re)store the final transcript.
      try { await store().setJSON(`${sessionId}/transcript.json`, { sessionId, durationSec: dur, transcript: body.transcript || [], at: new Date().toISOString() }); } catch (e) { console.error("voice transcript store:", e.message); }

      const b64 = typeof body.audioBase64 === "string" ? body.audioBase64 : "";
      if (b64) {
        if (b64.length > MAX_AUDIO_B64) {
          audioSkipped = "too_large";
        } else {
          try {
            const buf = Buffer.from(b64, "base64");
            const mime = /^[\w.+-]+\/[\w.+-]+$/.test(body.mime || "") ? body.mime : "audio/webm";
            const ext = mime.indexOf("mp4") >= 0 ? "mp4" : (mime.indexOf("ogg") >= 0 ? "ogg" : "webm");
            await store().set(`${sessionId}/recording.${ext}`, buf, { metadata: { mime, durationSec: dur } });
            audioStored = true;
          } catch (e) { console.error("voice audio store:", e.message); audioSkipped = "error"; }
        }
      }
      // Fallback: the caller joined (contact saved) but the call ended before it was
      // qualified. Submit the lobby contact once so the lead is never lost.
      try {
        const ld = await readLead(sessionId);
        if (ld && ld.email && EMAIL_RE.test(ld.email) && !ld.submitted) {
          await submitLead({
            type: "voice-intake",
            source: "AI voice assistant — joined, call ended early",
            name: ld.name, email: ld.email, Phone: ld.phone || "",
            company: ld.company || "", Notes: ld.comments || "",
            "Call length (s)": String(dur), "Voice session": sessionId, "Voice transcript": tText,
          });
          await writeLead(sessionId, { ...ld, submitted: true, endedAt: new Date().toISOString() });
        }
      } catch (e) { console.error("recording fallback submit:", e.message); }
      return { statusCode: 200, headers: { ...cors, "Content-Type": "application/json" }, body: JSON.stringify({ ok: true, sessionId, audioStored, audioSkipped }) };
    }

    return { statusCode: 400, headers: { ...cors, "Content-Type": "application/json" }, body: JSON.stringify({ error: "Unknown request type." }) };
  } catch (e) {
    console.error("realtime-finalize error:", e.message);
    return { statusCode: 500, headers: { ...cors, "Content-Type": "application/json" }, body: JSON.stringify({ error: "Could not save." }) };
  }
};
