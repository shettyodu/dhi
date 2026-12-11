/* Netlify Function: POST /.netlify/functions/intake-chat
   Asset Data Group — AI intake assistant. Takes the running transcript, returns
   the assistant's next reply, and when the conversation has qualified a lead
   (name + valid email + a sense of the data) it captures that lead through the
   existing adg-leads pipeline (Netlify Blobs + email to the ADG inbox).

   Body: { messages: [{role:"user"|"assistant", content:"..."}], saved?: boolean }
   Returns: { reply, complete, saved } or { error } */
const { chat } = require("../../lib/intake");
const { submitLead } = require("../../lib/adg-leads");
const { connectLambda } = require("@netlify/blobs");
const { limited, tooMany } = require("../../lib/rate-limit");

const cors = {
  "Access-Control-Allow-Origin": process.env.ALLOWED_ORIGIN || "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/* Map the extracted lead into the adg-leads shape. Standard fields (name/email/
   company) are top-level; everything else goes in with descriptive, capitalized
   keys so it is kept (adg-leads drops only the exact lowercase keys name/email/
   phone/type/source/vertical/referral_code) and reads well in the lead email. */
function toLead(lead) {
  return {
    type: "intake",
    source: "AI intake assistant",
    name: lead.name,
    email: lead.email,
    company: lead.company,
    Phone: lead.phone,
    Industry: lead.industry,
    "Data types": lead.dataTypes,
    "Volume / history": lead.volume,
    "Owns rights to license": lead.ownsRights,
    "Personal / regulated data": lead.regulated,
    "Government / municipal / utility": lead.sector,
    Timeline: lead.timeline,
    Notes: lead.notes,
  };
}

exports.handler = async (event) => {
  try { connectLambda(event); } catch (e) { /* auto-context fallback */ }
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: cors, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers: cors, body: JSON.stringify({ error: "Method not allowed" }) };

  const rl = await limited(event, "intake-chat", 40, 600);
  if (rl.over) return tooMany(cors, rl.retryAfter);

  let body = {};
  try { body = JSON.parse(event.body || "{}"); } catch (e) { /* ignore */ }

  try {
    const r = await chat(body);
    const out = { ...r.json };

    // Capture the lead once, server-side, the first time the model marks the
    // conversation complete with a usable name + email. The client echoes back
    // `saved` so we do not double-submit on any further turns.
    if (r.status === 200 && out.complete && !body.saved && out.lead && out.lead.name && EMAIL_RE.test(out.lead.email || "")) {
      try {
        const res = await submitLead(toLead(out.lead));
        out.saved = res.status === 200;
      } catch (e) { console.error("intake lead capture failed:", e.message); out.saved = false; }
    } else if (out.complete) {
      out.saved = !!body.saved;
    }
    // Do not leak the raw lead object back to the browser.
    delete out.lead;

    return { statusCode: r.status, headers: { ...cors, "Content-Type": "application/json" }, body: JSON.stringify(out) };
  } catch (e) {
    console.error("intake-chat error:", e.message);
    return { statusCode: 500, headers: cors, body: JSON.stringify({ error: "The assistant is unavailable right now." }) };
  }
};
