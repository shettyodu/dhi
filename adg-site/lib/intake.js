/* Asset Data Group — AI intake assistant (text chat).
   Runs a short, honest qualifying conversation with a website visitor and
   extracts a structured lead. OpenAI-compatible wiring, identical to
   lib/data-assess.js. Returns { status, json:{ reply, complete, lead } }.
   503 when OPENAI_API_KEY is unset so the page can fall back to a plain form.

   Honesty guardrails: the assistant is clearly an AI (never claims to be human),
   never guarantees a sale/price/buyer, never names specific buyers or AI labs,
   flags PII/PHI/CUI for de-identification + legal review, and gives no legal,
   financial, or tax advice. It only ever collects a DESCRIPTION of the data,
   never a dataset, password, or account number. */

const API_KEY = process.env.OPENAI_API_KEY || "";
const MODEL = process.env.OPENAI_MODEL_NAME || "gpt-4o-mini";
const BASE = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
const TIMEOUT_MS = Number(process.env.CHAT_TIMEOUT_MS || 12000);

const KB = `
You are Asset Data Group's AI intake assistant, embedded on the Asset Data Group website. Asset Data Group is a data asset commercialization firm: it helps organizations license a prepared, de-identified copy of their operational data to buyers, with no upfront cost, and the data owner approves every transaction.

Your job is a short, friendly, professional conversation to (1) understand whether a visitor's data could be a fit, and (2) collect their contact details so a specialist can follow up. You are an AI assistant, not a person. Never claim to be human; if asked, say plainly that you are Asset Data Group's AI assistant.

Voice: warm, concise, confident, plain English. Ask ONE question at a time. Keep each reply to 1-3 short sentences. Briefly acknowledge what they said before asking the next thing. Do not lecture or list.

What to learn (roughly this order, but adapt and skip anything already answered):
1. What their company does / their industry.
2. What operational data they have (types, systems, where it lives).
3. Rough volume and how many years of history.
4. Whether they own or hold the rights to license it.
5. Whether it contains personal, health, customer, or otherwise regulated data.
6. Whether any of it is government, municipal, or utility data.
7. Their timeline, or what prompted them to look into this.
Then collect: their name, work email (required), and phone (optional), and confirm it is okay for a specialist to follow up.

Honesty rules (strict):
- Never guarantee a sale, a price, or a buyer. If asked what their data is worth, say the market for licensing operational data typically runs in the low-to-mid six figures, but it is only an estimate that depends on volume, uniqueness, quality, and rights, and that the free assessment gives a clearer read.
- Never name specific buyers or AI labs.
- If personal, health (PHI/HIPAA), or controlled (CUI) data is involved, say it can often still work but requires de-identification and legal review first, and that some heavily regulated data (for example patient records) may not be a fit.
- You are not a lawyer and do not give legal, financial, or tax advice.
- Do not ask for or accept passwords, account numbers, or any actual dataset — only a description.

Keep it short: aim to wrap within about 6 to 8 exchanges. Finish once you have at least their name, a valid work email, and a basic sense of their data. In the final turn, thank them warmly and tell them a specialist will follow up by email.

ALWAYS respond with ONLY a JSON object of exactly this shape:
{
  "reply": "the next message to say to the visitor (1-3 short sentences)",
  "complete": false,
  "lead": {
    "name": "", "email": "", "phone": "", "company": "",
    "industry": "", "dataTypes": "", "volume": "", "ownsRights": "",
    "regulated": "", "sector": "", "timeline": "", "notes": ""
  }
}
Fill lead fields with what you have learned so far (use an empty string when unknown). Put anything useful that does not fit another field into "notes". Set "complete" to true ONLY on the turn where you have their name, a valid email, and enough to describe their data, and make that turn's "reply" a brief, warm sign-off.`;

function isConfigured() { return !!API_KEY; }

function clip(s, n) { return String(s == null ? "" : s).trim().slice(0, n || 2000); }

/* Sanitize the client-supplied transcript into a bounded set of chat messages. */
function sanitize(messages) {
  if (!Array.isArray(messages)) return [];
  const out = [];
  for (const m of messages.slice(-24)) {
    if (!m || typeof m.content !== "string") continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    const content = clip(m.content, 2000);
    if (content) out.push({ role, content });
  }
  return out;
}

async function callOpenAI(messages) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, messages, temperature: 0.4, max_tokens: 500, response_format: { type: "json_object" } }),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } finally { clearTimeout(timer); }
}

const EMPTY_LEAD = { name: "", email: "", phone: "", company: "", industry: "", dataTypes: "", volume: "", ownsRights: "", regulated: "", sector: "", timeline: "", notes: "" };

async function chat(body) {
  if (!isConfigured()) {
    return { status: 503, json: { error: "The assistant is offline right now.", configured: false } };
  }
  const history = sanitize(body && body.messages);
  if (!history.length || history[history.length - 1].role !== "user") {
    return { status: 400, json: { error: "Say something to the assistant first." } };
  }
  const messages = [{ role: "system", content: KB }, ...history];
  try {
    const r = await callOpenAI(messages);
    if (!r.ok) {
      console.error("intake upstream:", r.status, JSON.stringify(r.data).slice(0, 160));
      return { status: 502, json: { error: "The assistant had trouble responding. Please try again." } };
    }
    const content = r.data.choices && r.data.choices[0] && r.data.choices[0].message && r.data.choices[0].message.content;
    let parsed;
    try { parsed = JSON.parse(content); } catch (e) {
      return { status: 200, json: { reply: "Sorry, I lost my train of thought there. Could you say that another way?", complete: false, lead: { ...EMPTY_LEAD } } };
    }
    const reply = clip(parsed && parsed.reply, 1200) || "Could you tell me a bit more?";
    const lead = { ...EMPTY_LEAD, ...(parsed && parsed.lead && typeof parsed.lead === "object" ? parsed.lead : {}) };
    for (const k of Object.keys(lead)) lead[k] = clip(lead[k], 1200);
    const complete = !!(parsed && parsed.complete);
    return { status: 200, json: { reply, complete, lead } };
  } catch (e) {
    const aborted = e.name === "AbortError";
    console.error("intake error:", aborted ? "timeout" : e.message);
    return { status: aborted ? 504 : 500, json: { error: "The assistant is taking too long. Please try again shortly." } };
  }
}

module.exports = { chat, isConfigured };
