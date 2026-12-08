const express = require("express");
const { google } = require("googleapis");
const Project = require("../models/Project");
const ChatSync = require("../models/ChatSync");
const { PROJECT_ID } = require("../constants");
const { SYNC_ID, authedClient } = require("../services/googleAuth");
const requireAdmin = require("../middleware/requireAdmin");

/*
 * Risks raised in the site's Google Chat room → the Risk register tab.
 *
 * Every chat message is read and checked against risk signals (delays, labour
 * or material shortages, rain, cracks/leaks, safety incidents, payment hold-ups,
 * permits/NOCs, power or water cuts, cost overruns, and plain "issue / problem /
 * urgent"), in English and common Hinglish. A message that reads like a risk
 * becomes one record in state.chatRisks with a suggested category, likelihood,
 * impact, mitigation and owner, for the team to review on the dashboard
 * ("Add to register" or "Dismiss").
 *
 * No duplicates: one record per Chat message (its resource name is the id),
 * pushed only if absent. state.chatRisks is written only by this route
 * (PUT /api/state never touches it), so a browser save can't wipe it.
 */
const router = express.Router();

const DEFAULT_SPACE = process.env.CHAT_PHOTO_SPACE || "spaces/AAQAdEiPJJU";
const OVERLAP_MS = 2 * 24 * 60 * 60 * 1000;
const FIRST_SCAN_DAYS = 90; // the first check looks back this far, not the whole room history
let running = false;

// [category, pattern, suggested mitigation, owner, base impact]
const RULES = [
  ["Safety", /\b(accident|injur\w*|hurt|unsafe|safety|fell|fall(en)? from|electrocut\w*|shock|short[\s-]?circuit|fire broke|caught fire|smoke|helmet|harness|asbestos|collapse\w*|chot)\b/i,
    "Stop the activity until it is made safe. Record the incident, brief the crew, and check PPE, edge protection and isolation before restart.", "Safety", "High"],
  ["Compliance", /\b(noc|permit|sanction|licen[cs]e|inspection|notice|police|municipal|nagar nigam|mppkvvcl|fire (dept|department|officer)|pollution board|approval (pending|awaited|rejected|not))\b/i,
    "Name one person to chase the authority, keep a dated log of submissions, and plan the work that depends on it so it can wait.", "Compliance", "High"],
  ["Quality", /\b(crack\w*|leak\w*|seepage|damp\w*|defect\w*|damag\w*|broken|toot\w*|faulty|fault|sagging|rust\w*|corro\w*|poor quality|rework|redo|not level|uneven|kharab)\b/i,
    "Inspect and photograph it, find the cause before covering it up, and get the contractor to fix it at their cost before the next stage.", "Projects", "Medium"],
  ["Weather", /\b(rain\w*|monsoon|waterlog\w*|flood(?!\s*lights?)\w*|storm|baarish|barish|pani bhar)\b/i,
    "Re-sequence to covered or interior work, protect stored material, and keep pumps and tarpaulins on site.", "Projects", "Medium"],
  ["Labour", /\b(labou?r (short|shortage|not|absent|less|issue|problem)|manpower|workers? (not|absent|left|short|less)|no workers|strike|mazdoor|majdoor|karigar|did not come|didn'?t come|nahi aay?e|absent)\b/i,
    "Ask the contractor for a written manpower plan, hold back part of the payment against it, and line up a back-up crew.", "Projects", "Medium"],
  ["Material", /\b(shortage|out of stock|(material|cement|steel|sand|stock|item)s? (not available|unavailable)|not delivered|delivery (delay\w*|pending|late)|material (short|not|pending|delay\w*|late)|stock (over|finished)|khatam|nahi mila)\b/i,
    "Confirm a firm delivery date in writing, order the long-lead items now, and identify an alternative supplier.", "Purchase", "Medium"],
  ["Utilities", /\b(power cut|no power|no electricity|light (nahi|gayi|cut)|bijli|power (failure|off|issue)|water supply|no water|pani nahi|dg (not|issue|problem|fail\w*))\b/i,
    "Arrange back-up power (DG) or water tanker for critical work, and raise a complaint with the utility.", "Electrical", "Medium"],
  ["Finance", /\b(payment (pending|due|delay\w*|not (received|done|released|cleared))|advance (not|pending)|unpaid|outstanding|dues|bill (pending|not)|paisa nahi|fund\w* (short|not))\b/i,
    "Agree a payment schedule with the vendor, release against measured work, and flag the cash need to finance early.", "Finance", "Medium"],
  ["Cost", /\b(extra cost|extra charge|over ?budget|overrun|cost (increase|escalat\w*|more)|price (increase|hike|escalat\w*)|escalat\w*|additional (charge|cost|payment|amount)|exceed\w*|mehenga|mehnga)\b/i,
    "Get the extra in writing with a breakdown, check it against the BOQ, and approve or reject it before the work is done.", "Finance", "Medium"],
  ["Schedule", /\b(delay\w*|late|behind schedule|behind|postpon\w*|on hold|hold up|stopp?ed|halt\w*|stuck|slow|not started|not complete\w*|incomplete|waiting|pending|der ho|ruk\w*|band ho|kaam band)\b/i,
    "Find what is holding it up, agree a recovery date with the owner, and check whether it pushes anything on the critical path.", "Projects", "Medium"],
];
const GENERIC = /\b(risk\w*|issue\w*|problem\w*|concern\w*|danger\w*|warning|urgent\w*|asap|critical|serious|worr\w*|dikkat|samasya|pareshani)\b/i;
const HIGH_IMPACT = /\b(stop\w*|halt\w*|collapse\w*|accident|injur\w*|urgent\w*|critical|serious|danger\w*|major|kaam band|band ho)\b/i;
const HIGH_LIKE = /\b(again|still|repeated\w*|every ?day|daily|not yet|already|since \d|for \d+ days|phir se|abhi tak)\b/i;
// Messages that are good news, a greeting, or only a photo caption are not risks
const NOT_RISK = /^(ok|okay|done|noted|thanks?|thank you|good morning|gm|hi|hello|👍|✅)\b[\s.!]*$/i;
const RESOLVED = /\b(resolved|fixed|sorted|solved|completed|done now|ho gaya|theek ho gaya)\b/i;

function classify(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (t.length < 12 || NOT_RISK.test(t)) return null;
  const hits = RULES.filter((r) => r[1].test(t));
  const generic = GENERIC.test(t);
  if (!hits.length && !generic) return null;
  // "Schedule" words like "pending"/"waiting" alone are everyday chatter — need another signal
  if (hits.length === 1 && hits[0][0] === "Schedule" && !generic && !HIGH_IMPACT.test(t) && !/\b(delay\w*|behind|postpon\w*|on hold|stopp?ed|halt\w*|stuck|kaam band)\b/i.test(t)) return null;
  if (RESOLVED.test(t) && !generic) return null;
  const top = hits[0] || ["General", null,
    "Discuss at the next site meeting, name an owner, and decide whether it needs action now.", "Projects", "Medium"];
  const imp = HIGH_IMPACT.test(t) || hits.some((h) => h[4] === "High") ? "High" : top[4];
  const like = HIGH_LIKE.test(t) || hits.length >= 3 ? "High" : (hits.length ? "Medium" : "Low");
  return { cat: top[0], like, imp, mit: top[2], owner: top[3], tags: hits.map((h) => h[0]) };
}

// first line of the message, without @mentions, as a short risk title
function title(text) {
  const t = String(text || "").replace(/@[A-Z][\w.']*(?:\s+[A-Z][\w.']*){0,3}\s*(?:\([A-Z]{2,5}\))?/g, "").trim();
  const line = (t.split(/\n/).find((l) => l.trim()) || t).replace(/\s+/g, " ").trim();
  return line.length > 120 ? line.slice(0, 117) + "…" : line;
}

// POST /api/chat-risks/sync — find risk messages posted since the last check.
// Open like the photo/quote syncs: it only reads the team's own chat, and is idempotent.
router.post("/sync", async (req, res) => {
  if (running) return res.status(409).json({ error: "A risk check is already running — try again in a moment", busy: true });
  running = true;
  try {
    const { client, sync } = await authedClient();
    const chat = google.chat({ version: "v1", auth: client });
    const space = sync.photoSpaceId || DEFAULT_SPACE;

    const doc = await Project.findById(PROJECT_ID, { "state.chatRisks": 1 }).lean();
    let existing = (doc && doc.state && doc.state.chatRisks) || [];
    // Records still waiting for review are re-tested with the current rules: ones that no
    // longer read like a risk are dropped. Anything added or dismissed is left as it is.
    const prune = existing.filter((r) => (r.status || "new") === "new" && !classify(r.text)).map((r) => r.id);
    if (prune.length) {
      await Project.updateOne({ _id: PROJECT_ID }, { $pull: { "state.chatRisks": { id: { $in: prune } } } });
      existing = existing.filter((r) => !prune.includes(r.id));
    }
    const have = new Set(existing.map((r) => r.id));
    const since = sync.risksSyncedUntil
      ? new Date(new Date(sync.risksSyncedUntil).getTime() - OVERLAP_MS)
      : new Date(Date.now() - FIRST_SCAN_DAYS * 24 * 60 * 60 * 1000);

    const found = [];
    let scanned = 0, newest = null, pageToken;
    do {
      const { data } = await chat.spaces.messages.list({
        parent: space, pageSize: 1000, pageToken, filter: `createTime > "${since.toISOString()}"`,
      });
      (data.messages || []).forEach((m) => {
        scanned++;
        if (m.createTime && (!newest || m.createTime > newest)) newest = m.createTime;
        if (have.has(m.name)) return;
        const c = classify(m.text);
        if (!c) return;
        have.add(m.name);
        found.push({
          id: m.name, time: m.createTime || null, sender: (m.sender && m.sender.displayName) || "",
          text: String(m.text || "").slice(0, 1500), desc: title(m.text), ...c, status: "new",
        });
      });
      pageToken = data.nextPageToken;
    } while (pageToken);
    found.sort((a, b) => String(a.time).localeCompare(String(b.time)));

    let added = 0;
    if (found.length) {
      // re-check ids inside the update too, so a parallel run can never add one twice
      const fresh = await Project.findById(PROJECT_ID, { "state.chatRisks.id": 1 }).lean();
      const ids = new Set(((fresh && fresh.state && fresh.state.chatRisks) || []).map((r) => r.id));
      const toAdd = found.filter((r) => !ids.has(r.id));
      if (toAdd.length) {
        await Project.updateOne({ _id: PROJECT_ID }, { $push: { "state.chatRisks": { $each: toAdd } } }, { upsert: true });
        added = toAdd.length;
      }
    }
    const update = { risksLastRunAt: new Date() };
    if (newest) update.risksSyncedUntil = newest;
    await ChatSync.updateOne({ _id: SYNC_ID }, { $set: update });

    res.json({ added, removed: prune.length, scanned, since: since.toISOString() });
  } catch (err) {
    if (err.code === "NOT_CONNECTED") return res.status(409).json({ error: "Google is not connected yet — an admin must click Reconnect Google once" });
    const detail = (err.response && err.response.data && err.response.data.error && err.response.data.error.message) || err.message;
    console.error("POST /api/chat-risks/sync failed:", detail);
    res.status(500).json({ error: "Could not read risks from Google Chat: " + detail });
  } finally {
    running = false;
  }
});

// PATCH /api/chat-risks/status  { id, status: "new"|"added"|"dismissed", riskId? }
router.patch("/status", requireAdmin, async (req, res) => {
  try {
    const { id, status, riskId } = req.body || {};
    if (!id || !["new", "added", "dismissed"].includes(status)) return res.status(400).json({ error: "id and a valid status are required" });
    const set = { "state.chatRisks.$.status": status };
    if (riskId !== undefined) set["state.chatRisks.$.riskId"] = riskId;
    const r = await Project.updateOne({ _id: PROJECT_ID, "state.chatRisks.id": id }, { $set: set });
    if (!r.matchedCount) return res.status(404).json({ error: "Chat risk not found" });
    res.json({ ok: true });
  } catch (err) {
    console.error("PATCH /api/chat-risks/status failed:", err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.classify = classify;
