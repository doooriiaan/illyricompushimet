import { createHash, createCipheriv, createDecipheriv, randomBytes, pbkdf2Sync, timingSafeEqual } from "node:crypto";
import { getDatabase } from "@netlify/database";
import { getStore } from "@netlify/blobs";

const COOKIE = "illyricom_session";
const SESSION_TTL = 12 * 60 * 60;
const MAX_JSON_SIZE = 1_000_000;
const MAX_ATTACHMENT_SIZE = 4 * 1024 * 1024;
const MAX_PROFILE_PHOTO_SIZE = 2 * 1024 * 1024;
const GRAPH_API = "https://graph.microsoft.com/v1.0";
const ADMINS = [["arditi", "Arditi"], ["orgesa", "Orgesa"], ["altrim", "Altrim"], ["hajdin", "Hajdin"]];
const WORKER_PASSWORD_PREFIX = (process.env.ILLYRICOM_WORKER_PASSWORD_PREFIX || "").trim();
const WORKERS = [
  ["e01", "dorian", "Dorian Krasniqi"], ["e02", "triumf", "Triumf Kurti"], ["e03", "dion", "Dion Bogaj"],
  ["e04", "adhurim", "Adhurim Gashi"], ["e05", "fion", "Fion Islami"], ["e06", "rinor", "Rinor Halili"],
  ["e07", "orgesa-e07", "Orgesa Berisha"], ["e08", "rinesa", "Rinesa Ibishi"], ["e09", "hamdi", "Hamdi Rexha"],
  ["e10", "ernis", "Ernis Kasumi"], ["e11", "hajdin-e11", "Hajdin Veliqi"],
  ["e12", "altrim-e12", "Altrim Havolli"], ["e13", "ardit-kuci", "Ardit Kuci"],
];
const INITIAL_LEAVE_BALANCES_2026 = {
  "altrim-e12": 11, "hajdin-e11": 11, hamdi: 6, ernis: 11, rinesa: 7, fion: 7,
  adhurim: 7, "orgesa-e07": 5, dion: 7, dorian: 7, rinor: 5, triumf: 6, "ardit-kuci": 0,
};
const FILE_TYPES = {
  ".pdf": { mime: "application/pdf", valid: bytes => bytes.subarray(0, 5).toString() === "%PDF-" },
  ".png": { mime: "image/png", valid: bytes => bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
  ".jpg": { mime: "image/jpeg", valid: bytes => bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 },
  ".jpeg": { mime: "image/jpeg", valid: bytes => bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 },
};

let database;
const db = () => database ??= getDatabase();
const pool = () => db().pool;
const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const response = (value, status = 200, headers = {}) => new Response(
  typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value),
  { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers } },
);
const json = (value, status = 200, headers = {}) => response(value, status, { "Content-Type": "application/json; charset=utf-8", ...headers });
const fail = (status, error) => json({ error }, status);
const sha256 = value => createHash("sha256").update(value).digest("hex");
const makeHash = password => {
  const salt = randomBytes(16);
  const digest = pbkdf2Sync(password, salt, 310_000, 32, "sha256");
  return `pbkdf2_sha256$310000$${salt.toString("hex")}$${digest.toString("hex")}`;
};
const verifyHash = (password, encoded) => {
  try {
    const [algo, rounds, saltHex, expectedHex] = encoded.split("$");
    if (algo !== "pbkdf2_sha256" || !/^\d+$/.test(rounds) || !/^[0-9a-f]+$/i.test(saltHex) || !/^[0-9a-f]+$/i.test(expectedHex)) return false;
    const expected = Buffer.from(expectedHex, "hex");
    const actual = pbkdf2Sync(password, Buffer.from(saltHex, "hex"), Number(rounds), expected.length, "sha256");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch { return false; }
};
const tx = async fn => {
  const client = await pool().connect();
  try { await client.query("BEGIN"); const value = await fn(client); await client.query("COMMIT"); return value; }
  catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
  finally { client.release(); }
};
const query = async (text, values = []) => (await pool().query(text, values)).rows;
const parseCookies = header => Object.fromEntries((header || "").split(";").map(item => {
  const at = item.indexOf("=");
  return at < 0 ? ["", ""] : [item.slice(0, at).trim(), decodeURIComponent(item.slice(at + 1).trim())];
}));
const setCookie = token => `${COOKIE}=${token}; Path=/; Max-Age=${SESSION_TTL}; HttpOnly; SameSite=Strict; Secure`;
const clearCookie = `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure`;
const toUser = row => ({ id: row.id, username: row.username, name: row.display_name, role: row.role, active: Boolean(row.active), mustChangePassword: Boolean(row.must_change_password), photoUpdatedAt: row.profile_photo_updated_at || null });
const toRequest = row => ({
  id: row.id, userId: row.user_id, type: row.type, start: row.start_date, end: row.end_date, note: row.note,
  status: row.status, createdAt: row.created_at, createdBy: row.created_by, decidedAt: row.decided_at,
  decidedBy: row.decided_by_name, adminComment: row.admin_comment,
  attachment: row.attachment_id ? { id: row.attachment_id, name: row.attachment_name, size: Number(row.attachment_size), createdAt: row.attachment_created_at } : null,
  teamsSynced: Number(row.teams_synced || 0), teamsTotal: Number(row.teams_total || 0), teamsFailed: Number(row.teams_failed || 0),
  halfDayPeriod: row.half_day_period || null,
  change: row.change_id ? { id: row.change_id, action: row.change_action, start: row.change_start_date, end: row.change_end_date, type: row.change_type, note: row.change_note, halfDayPeriod: row.change_half_day_period, status: row.change_status, createdAt: row.change_created_at, decidedAt: row.change_decided_at, decidedBy: row.change_decided_by_name, adminComment: row.change_admin_comment } : null,
});
const toAudit = row => ({ id: String(row.id), actor: row.actor, action: row.action, target: row.target, userId: row.user_id, requestId: row.request_id, detail: row.detail, at: row.at });
const attachmentKey = () => {
  const value = (process.env.ILLYRICOM_ATTACHMENT_KEY || "").trim();
  if (!/^[0-9a-f]{64}$/i.test(value)) return null;
  return Buffer.from(value, "hex");
};
const encryptFile = data => {
  const key = attachmentKey();
  if (!key) throw new Error("attachment_key_missing");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
};
const decryptFile = data => {
  const key = attachmentKey();
  if (!key || data.length < 28) throw new Error("attachment_key_missing");
  const iv = data.subarray(0, 12), tag = data.subarray(data.length - 16), ciphertext = data.subarray(12, data.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
};
const blobStore = () => getStore("illyricom-private-attachments", { consistency: "strong" });
const uuid5 = name => {
  const namespace = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");
  const hash = createHash("sha1").update(namespace).update(name).digest().subarray(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

function getTeamsConfig() {
  const tenant = (process.env.ILLYRICOM_GRAPH_TENANT_ID || "").trim();
  const clientId = (process.env.ILLYRICOM_GRAPH_CLIENT_ID || "").trim();
  const clientSecret = (process.env.ILLYRICOM_GRAPH_CLIENT_SECRET || "").trim();
  const mailboxes = (process.env.ILLYRICOM_TEAMS_ADMIN_EMAILS || "").split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
  if (!tenant || !clientId || !clientSecret || mailboxes.length !== 4 || new Set(mailboxes).size !== 4 || mailboxes.some(value => !value.includes("@"))) return null;
  return { tenant, clientId, clientSecret, mailboxes, timeZone: (process.env.ILLYRICOM_TEAMS_TIME_ZONE || "Central European Standard Time").trim() };
}

async function graphToken(config) {
  const url = `https://login.microsoftonline.com/${encodeURIComponent(config.tenant)}/oauth2/v2.0/token`;
  let result;
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }),
      signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`token_http_${res.status}`);
    result = await res.json();
  } catch (error) { throw new Error(error.message?.startsWith("token_http_") ? error.message : "token_network_error"); }
  if (!result.access_token) throw new Error("token_missing");
  return result.access_token;
}

async function createTeamsEvent(mailbox, requestInfo, token, timeZone) {
  const transactionId = uuid5(`illyricom-leave:${requestInfo.id}:${mailbox}`);
  const graphMailbox = encodeURIComponent(mailbox).replace(/%40/gi, "@");
  const url = `${GRAPH_API}/users/${graphMailbox}/events`;
  let eventStart, eventEnd, isAllDay;
  if (requestInfo.halfDayPeriod) {
    eventStart = { dateTime: `${requestInfo.start}T${requestInfo.halfDayPeriod === "morning" ? "08:00:00" : "12:00:00"}`, timeZone };
    eventEnd = { dateTime: `${requestInfo.start}T${requestInfo.halfDayPeriod === "morning" ? "12:00:00" : "16:00:00"}`, timeZone };
    isAllDay = false;
  } else {
    const end = new Date(`${requestInfo.end}T00:00:00Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    eventStart = { dateTime: `${requestInfo.start}T00:00:00`, timeZone };
    eventEnd = { dateTime: `${end.toISOString().slice(0, 10)}T00:00:00`, timeZone };
    isAllDay = true;
  }
  try {
    const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ subject: `${requestInfo.name} — Pushim`, body: { contentType: "text", content: "Pushim i miratuar në ILLYRICOM." },
        start: eventStart, end: eventEnd, isAllDay, showAs: "free", isReminderOn: false, transactionId }), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return ["", `event_http_${res.status}`];
    const result = await res.json();
    return result.id ? [result.id, ""] : ["", "event_invalid_response"];
  } catch { return ["", "event_network_error"]; }
}

async function updateTeamsCalendar(requestId, actorId) {
  const config = getTeamsConfig();
  if (!config) return { configured: false, synced: 0, total: 0, failed: 0 };
  const [req] = await query("SELECT r.*,u.display_name FROM leave_requests r JOIN users u ON u.id=r.user_id WHERE r.id=$1 AND r.status='approved'", [requestId]);
  if (!req) return { configured: true, synced: 0, total: 0, failed: 0 };
  const rows = await query("SELECT * FROM teams_calendar_sync WHERE request_id=$1 AND status='synced'", [requestId]);
  if (!rows.length) return syncTeamsCalendar(requestId, actorId);
  let token;
  try { token = await graphToken(config); } catch { return { configured: true, synced: 0, total: rows.length, failed: rows.length }; }
  const stamp = now();
  const results = await Promise.all(rows.map(async row => {
    try {
      const mailbox = encodeURIComponent(row.mailbox).replace(/%40/gi, "@");
      const eventUrl = `${GRAPH_API}/users/${mailbox}/events/${encodeURIComponent(row.event_id)}`;
      let start, end, isAllDay;
      if (req.half_day_period) {
        start = { dateTime: `${req.start_date}T${req.half_day_period === "morning" ? "08:00:00" : "12:00:00"}`, timeZone: config.timeZone };
        end = { dateTime: `${req.start_date}T${req.half_day_period === "morning" ? "12:00:00" : "16:00:00"}`, timeZone: config.timeZone }; isAllDay = false;
      } else {
        const last = new Date(`${req.end_date}T00:00:00Z`); last.setUTCDate(last.getUTCDate()+1);
        start = { dateTime: `${req.start_date}T00:00:00`, timeZone: config.timeZone }; end = { dateTime: `${last.toISOString().slice(0,10)}T00:00:00`, timeZone: config.timeZone }; isAllDay = true;
      }
      const res = await fetch(eventUrl,{method:"PATCH",headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json"},body:JSON.stringify({subject:`${req.display_name} — Pushim`,start,end,isAllDay}),signal:AbortSignal.timeout(15_000)});
      return [row, res.ok, res.ok ? "" : `event_http_${res.status}`];
    } catch { return [row,false,"event_network_error"]; }
  }));
  await tx(async client=>{
    for(const [row,ok,error] of results) await client.query("UPDATE teams_calendar_sync SET status=$1,error_code=$2,updated_at=$3 WHERE request_id=$4 AND mailbox=$5",[ok?"synced":"failed",error,stamp,requestId,row.mailbox]);
    await addAudit(client,actorId,"përditësoi","kalendarët e Teams",req.user_id,requestId,`Pushimi u përditësua në ${results.filter(x=>x[1]).length} nga ${rows.length} kalendarë.`,stamp);
  });
  const synced=results.filter(x=>x[1]).length;
  return {configured:true,synced,total:rows.length,failed:rows.length-synced};
}
async function removeTeamsCalendarEvents(requestId, actorId) {
  const config=getTeamsConfig();
  if(!config)return {configured:false,synced:0,total:0,failed:0};
  const [req]=await query("SELECT user_id FROM leave_requests WHERE id=$1",[requestId]);
  const rows=await query("SELECT * FROM teams_calendar_sync WHERE request_id=$1 AND status='synced'",[requestId]);
  if(!rows.length)return {configured:true,synced:0,total:0,failed:0};
  let token;
  try{token=await graphToken(config);}catch{return {configured:true,synced:0,total:rows.length,failed:rows.length};}
  const results=await Promise.all(rows.map(async row=>{try{const mailbox=encodeURIComponent(row.mailbox).replace(/%40/gi,"@");const res=await fetch(`${GRAPH_API}/users/${mailbox}/events/${encodeURIComponent(row.event_id)}`,{method:"DELETE",headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(15_000)});return [row,res.ok||res.status===404,res.ok||res.status===404?"":`event_http_${res.status}`];}catch{return [row,false,"event_network_error"];}}));
  const stamp=now();
  await tx(async client=>{for(const [row,ok,error] of results)await client.query("UPDATE teams_calendar_sync SET status=$1,error_code=$2,updated_at=$3 WHERE request_id=$4 AND mailbox=$5",[ok?"deleted":"failed",error,stamp,requestId,row.mailbox]);await addAudit(client,actorId,"përditësoi","kalendarët e Teams",req?.user_id||actorId,requestId,`Anulimi u reflektua në ${results.filter(x=>x[1]).length} nga ${rows.length} kalendarë.`,stamp);});
  const synced=results.filter(x=>x[1]).length;
  return {configured:true,synced,total:rows.length,failed:rows.length-synced};
}

async function syncTeamsCalendar(requestId, actorId) {
  const config = getTeamsConfig();
  if (!config) return { configured: false, synced: 0, total: 0, failed: 0 };
  const [req] = await query("SELECT r.*, u.display_name FROM leave_requests r JOIN users u ON u.id=r.user_id WHERE r.id=$1 AND r.status='approved'", [requestId]);
  if (!req) return { configured: true, synced: 0, total: 0, failed: 0 };
  if (req.end_date < new Date().toISOString().slice(0, 10)) return { configured: true, synced: 0, total: 0, failed: 0, expired: true };
  const existingRows = await query("SELECT * FROM teams_calendar_sync WHERE request_id=$1", [requestId]);
  const existing = new Map(existingRows.map(row => [row.mailbox, row]));
  const targets = config.mailboxes.filter(mailbox => !existing.has(mailbox) || existing.get(mailbox).status !== "synced");
  let counts;
  if (targets.length) {
    const info = { id: requestId, name: req.display_name, start: req.start_date, end: req.end_date, halfDayPeriod: req.half_day_period || null };
    let results;
    try {
      const token = await graphToken(config);
      results = Object.fromEntries(await Promise.all(targets.map(async mailbox => [mailbox, await createTeamsEvent(mailbox, info, token, config.timeZone)])));
    } catch (error) { results = Object.fromEntries(targets.map(mailbox => [mailbox, ["", error.message || "token_network_error"]])); }
    const stamp = now();
    await tx(async client => {
      for (const mailbox of targets) {
        const [eventId, errorCode] = results[mailbox];
        await client.query(`INSERT INTO teams_calendar_sync(request_id,mailbox,event_id,status,error_code,transaction_id,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(request_id,mailbox) DO UPDATE SET event_id=EXCLUDED.event_id,status=EXCLUDED.status,
          error_code=EXCLUDED.error_code,transaction_id=EXCLUDED.transaction_id,updated_at=EXCLUDED.updated_at`,
          [requestId, mailbox, eventId, eventId ? "synced" : "failed", errorCode, uuid5(`illyricom-leave:${requestId}:${mailbox}`), stamp]);
      }
      const rows = await client.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status='synced')::int AS synced FROM teams_calendar_sync WHERE request_id=$1", [requestId]);
      counts = rows.rows[0];
      await client.query("INSERT INTO audit_log(actor_id,action,target,user_id,request_id,detail,at) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [actorId, "sinkronizoi", "kalendarët e Teams", req.user_id, requestId, `Pushimi u shtua në ${counts.synced} nga ${counts.total} kalendarë.`, stamp]);
    });
  } else {
    [counts] = await query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status='synced')::int AS synced FROM teams_calendar_sync WHERE request_id=$1", [requestId]);
  }
  const synced = Number(counts?.synced || 0);
  return { configured: true, synced, total: config.mailboxes.length, failed: config.mailboxes.length - synced };
}

async function currentUser(request) {
  const token = parseCookies(request.headers.get("cookie"))[COOKIE];
  if (!token) return null;
  const [user] = await query(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=$1 AND s.expires_at>$2 AND u.active=TRUE`, [sha256(token), Math.floor(Date.now() / 1000)]);
  return user || null;
}
async function requireUser(request, roles = null, allowPasswordChange = false) {
  const user = await currentUser(request);
  if (!user) return { error: fail(401, "Hyr përsëri për të vazhduar.") };
  if (roles && !roles.includes(user.role)) return { error: fail(403, "Nuk ke leje për këtë veprim.") };
  if (user.must_change_password && !allowPasswordChange) return { error: fail(428, "Ndërro fjalëkalimin para se të vazhdosh.") };
  return { user };
}
function checkOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host");
  const scheme = (request.headers.get("x-forwarded-proto") || new URL(request.url).protocol.slice(0, -1)).split(",")[0].trim();
  const expected = host ? `${scheme}://${host}` : new URL(request.url).origin;
  const configured = (process.env.ILLYRICOM_PUBLIC_ORIGIN || "").replace(/\/$/, "");
  return origin === expected || (configured && origin === configured) ? null : fail(403, "Origjina e kërkesës nuk lejohet.");
}
async function readJson(request) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_JSON_SIZE) throw new Error("Kërkesa është tepër e madhe.");
  const raw = await request.text();
  if (Buffer.byteLength(raw) > MAX_JSON_SIZE) throw new Error("Kërkesa është tepër e madhe.");
  const value = JSON.parse(raw || "{}");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Formati i kërkesës nuk është i vlefshëm.");
  return value;
}
const addAudit = async (client, actorId, action, target, userId, requestId = null, detail = "", at = now()) => {
  await client.query("INSERT INTO audit_log(actor_id,action,target,user_id,request_id,detail,at) VALUES($1,$2,$3,$4,$5,$6,$7)", [actorId, action, target, userId, requestId, detail, at]);
};

const leaveYearNow = () => new Date().getUTCFullYear();
function leaveDaysByYear(start, end, halfDayPeriod = null) {
  const result = new Map();
  const add = (date, amount) => {
    const year = date.getUTCFullYear(), month = date.getUTCMonth(), day = date.getUTCDate();
    const entry = result.get(year) || { days: 0, carryoverEligibleDays: 0 };
    entry.days += amount;
    if (month < 5 || (month === 5 && day <= 30)) entry.carryoverEligibleDays += amount;
    result.set(year, entry);
  };
  const first = new Date(`${start}T00:00:00Z`), last = new Date(`${end}T00:00:00Z`);
  for (const date = new Date(first); date <= last; date.setUTCDate(date.getUTCDate() + 1)) {
    const weekday = date.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    add(date, halfDayPeriod && start === end ? 0.5 : 1);
  }
  return result;
}
async function ensureLeaveBalance(client, userId, year) {
  const existing = await client.query("SELECT * FROM leave_balances WHERE user_id=$1 AND year=$2 FOR UPDATE", [userId, year]);
  if (existing.rows[0]) return existing.rows[0];
  let carryover = 0;
  if (year > 2026) {
    const previous = await ensureLeaveBalance(client, userId, year - 1);
    carryover = Math.max(0, Number(previous.remaining_days) || 0);
  }
  const stamp = now(), expiry = year > 2026 ? `${year}-06-30` : null;
  const inserted = await client.query(`INSERT INTO leave_balances(user_id,year,remaining_days,carryover_days,carryover_expires_on,updated_at)
    VALUES($1,$2,0,$3,$4,$5) RETURNING *`, [userId, year, carryover, expiry, stamp]);
  return inserted.rows[0];
}
async function takeBalanceDays(client, userId, year, days, carryoverEligibleDays = 0) {
  if (days <= 0) return { remainingDays: 0, carryoverDays: 0 };
  const row = await ensureLeaveBalance(client, userId, year);
  const beforeExpiry = row.carryover_expires_on && now().slice(0, 10) <= row.carryover_expires_on;
  const eligible = beforeExpiry ? Math.min(days, carryoverEligibleDays) : 0;
  const carryoverDays = Math.min(Math.max(Number(row.carryover_days) || 0, 0), eligible);
  const remainingDays = days - carryoverDays;
  await client.query("UPDATE leave_balances SET remaining_days=remaining_days-$1,carryover_days=carryover_days-$2,updated_at=$3 WHERE user_id=$4 AND year=$5",
    [remainingDays, carryoverDays, now(), userId, year]);
  return { remainingDays, carryoverDays };
}
async function returnBalanceDays(client, userId, year, remainingDays, carryoverDays = 0) {
  if (remainingDays <= 0 && carryoverDays <= 0) return;
  await ensureLeaveBalance(client, userId, year);
  await client.query("UPDATE leave_balances SET remaining_days=remaining_days+$1,carryover_days=carryover_days+$2,updated_at=$3 WHERE user_id=$4 AND year=$5",
    [remainingDays, carryoverDays, now(), userId, year]);
}
async function recordLeaveBalanceUsage(client, requestInfo, { deduct = true } = {}) {
  const [owner] = (await client.query("SELECT role FROM users WHERE id=$1", [requestInfo.user_id])).rows;
  if (owner?.role !== "employee") return;
  const byYear = leaveDaysByYear(requestInfo.start_date, requestInfo.end_date, requestInfo.half_day_period);
  for (const [year, usage] of byYear) {
    const used = deduct
      ? await takeBalanceDays(client, requestInfo.user_id, year, usage.days, usage.carryoverEligibleDays)
      : { remainingDays: usage.days, carryoverDays: 0 };
    if (used.remainingDays || used.carryoverDays) {
      await client.query(`INSERT INTO leave_balance_deductions(request_id,year,remaining_days,carryover_days)
        VALUES($1,$2,$3,$4) ON CONFLICT(request_id,year) DO UPDATE SET remaining_days=EXCLUDED.remaining_days,carryover_days=EXCLUDED.carryover_days`,
      [requestInfo.id, year, used.remainingDays, used.carryoverDays]);
    }
  }
}
async function restoreLeaveBalanceUsage(client, requestInfo, { legacy = true } = {}) {
  const { rows } = await client.query("SELECT * FROM leave_balance_deductions WHERE request_id=$1 FOR UPDATE", [requestInfo.id]);
  if (rows.length) {
    for (const usage of rows) await returnBalanceDays(client, requestInfo.user_id, usage.year, Number(usage.remaining_days), Number(usage.carryover_days));
    await client.query("DELETE FROM leave_balance_deductions WHERE request_id=$1", [requestInfo.id]);
    return true;
  }
  if (legacy) {
    const byYear = leaveDaysByYear(requestInfo.start_date, requestInfo.end_date, requestInfo.half_day_period);
    for (const [year, usage] of byYear) await returnBalanceDays(client, requestInfo.user_id, year, usage.days, 0);
  }
  return false;
}
async function updateLegacyApprovedUsage(client, oldRequest, newRequest) {
  const years = new Set([...leaveDaysByYear(oldRequest.start_date, oldRequest.end_date, oldRequest.half_day_period).keys(), ...leaveDaysByYear(newRequest.start_date, newRequest.end_date, newRequest.half_day_period).keys()]);
  const oldDays = leaveDaysByYear(oldRequest.start_date, oldRequest.end_date, oldRequest.half_day_period);
  const nextDays = leaveDaysByYear(newRequest.start_date, newRequest.end_date, newRequest.half_day_period);
  for (const year of years) {
    const delta = (nextDays.get(year)?.days || 0) - (oldDays.get(year)?.days || 0);
    const carryoverEligibleDelta = Math.max(0, (nextDays.get(year)?.carryoverEligibleDays || 0) - (oldDays.get(year)?.carryoverEligibleDays || 0));
    if (delta > 0) await takeBalanceDays(client, oldRequest.user_id, year, delta, carryoverEligibleDelta);
    if (delta < 0) await returnBalanceDays(client, oldRequest.user_id, year, -delta, 0);
  }
}
async function updateApprovedLeaveBalance(client, requestInfo, nextRequest = null) {
  const usage = await client.query("SELECT 1 FROM leave_balance_deductions WHERE request_id=$1 LIMIT 1", [requestInfo.id]);
  if (usage.rows.length) {
    await restoreLeaveBalanceUsage(client, requestInfo, { legacy: false });
    if (nextRequest) await recordLeaveBalanceUsage(client, nextRequest);
    return;
  }
  if (nextRequest) {
    await updateLegacyApprovedUsage(client, requestInfo, nextRequest);
    await recordLeaveBalanceUsage(client, nextRequest, { deduct: false });
  } else {
    await restoreLeaveBalanceUsage(client, requestInfo);
  }
}

async function getStatus() {
  const [row] = await query("SELECT EXISTS(SELECT 1 FROM users) AS has_users");
  return json({ setupRequired: !row.has_users, setupTokenRequired: true, maxAttachmentSize: MAX_ATTACHMENT_SIZE, maxAttachmentMb: 4 });
}
async function getSnapshot(request) {
  const auth = await requireUser(request);
  if (auth.error) return auth.error;
  const user = auth.user;
  const employeeFilter = user.role === "employee";
  const rows = await query(`SELECT r.*, owner.display_name AS created_by, decider.display_name AS decided_by_name,
      a.id AS attachment_id, a.original_name AS attachment_name, a.size AS attachment_size, a.created_at AS attachment_created_at,
      (SELECT COUNT(*)::int FROM teams_calendar_sync tcs WHERE tcs.request_id=r.id AND tcs.status='synced') AS teams_synced,
      (SELECT COUNT(*)::int FROM teams_calendar_sync tcs WHERE tcs.request_id=r.id) AS teams_total,
      (SELECT COUNT(*)::int FROM teams_calendar_sync tcs WHERE tcs.request_id=r.id AND tcs.status='failed') AS teams_failed,
      lc.id AS change_id, lc.action AS change_action, lc.new_start_date AS change_start_date, lc.new_end_date AS change_end_date,
      lc.new_type AS change_type, lc.new_note AS change_note, lc.new_half_day_period AS change_half_day_period,
      lc.status AS change_status, lc.created_at AS change_created_at, lc.decided_at AS change_decided_at,
      change_decider.display_name AS change_decided_by_name, lc.admin_comment AS change_admin_comment
    FROM leave_requests r JOIN users owner ON owner.id=r.user_id LEFT JOIN users decider ON decider.id=r.decided_by
    LEFT JOIN attachments a ON a.request_id=r.id
    LEFT JOIN LATERAL (SELECT c.* FROM leave_change_requests c WHERE c.request_id=r.id ORDER BY c.created_at DESC LIMIT 1) lc ON TRUE
    LEFT JOIN users change_decider ON change_decider.id=lc.decided_by
    ${employeeFilter ? "WHERE r.user_id=$1" : ""} ORDER BY r.created_at DESC`, employeeFilter ? [user.id] : []);
  const users = user.role === "admin"
    ? await query("SELECT * FROM users ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, id")
    : [user];
  const balanceUserIds = users.filter(u => u.role === "employee").map(u => u.id);
  const balanceRows = balanceUserIds.length ? await query(`SELECT user_id,year,remaining_days,carryover_days,carryover_expires_on
    FROM leave_balances WHERE user_id=ANY($1::text[]) ORDER BY year`, [balanceUserIds]) : [];
  const leaveBalances = balanceRows.map(b => ({ userId: b.user_id, year: Number(b.year), remainingDays: Number(b.remaining_days), carryoverDays: Number(b.carryover_days), carryoverExpiresOn: b.carryover_expires_on || null }));
  const audits = user.role === "admin"
    ? await query(`SELECT a.*, actor.display_name AS actor FROM audit_log a JOIN users actor ON actor.id=a.actor_id ORDER BY a.at DESC,a.id DESC LIMIT 500`)
    : await query(`SELECT a.*, actor.display_name AS actor FROM audit_log a JOIN users actor ON actor.id=a.actor_id WHERE a.user_id=$1 ORDER BY a.at DESC,a.id DESC LIMIT 100`, [user.id]);
  return json({ user: toUser(user), users: users.map(toUser), requests: rows.map(toRequest), leaveBalances, audit: audits.map(toAudit), serverTime: now() });
}

async function setupAccounts(data) {
  const expected = process.env.ILLYRICOM_SETUP_TOKEN || "";
  const supplied = typeof data.setupToken === "string" ? data.setupToken : "";
  const a = Buffer.from(expected), b = Buffer.from(supplied);
  if (!expected || a.length !== b.length || !timingSafeEqual(a, b)) return fail(403, "Tokeni i konfigurimit nuk është i saktë.");
  if (!/^[\x21-\x7e]{10,100}$/.test(WORKER_PASSWORD_PREFIX)) return fail(503, "Konfigurimi i fjalëkalimeve fillestare mungon në hostim.");
  const passwords = data.passwords || {};
  for (const [username] of ADMINS) if (typeof passwords[username] !== "string" || passwords[username].length < 10) return fail(400, `Vendos fjalëkalim me të paktën 10 karaktere për ${username}.`);
  try {
    await tx(async client => {
      await client.query("SELECT pg_advisory_xact_lock(192004)");
      const { rows } = await client.query("SELECT EXISTS(SELECT 1 FROM users) AS has_users");
      if (rows[0].has_users) { const error = new Error("Konfigurimi fillestar është kryer tashmë."); error.status = 409; throw error; }
      const stamp = now();
      for (let i = 0; i < ADMINS.length; i++) {
        const [username, name] = ADMINS[i];
        await client.query("INSERT INTO users(id,username,display_name,role,password_hash,must_change_password,created_at) VALUES($1,$2,$3,'admin',$4,TRUE,$5)", [`a${i + 1}`, username, name, makeHash(passwords[username]), stamp]);
      }
      for (const [id, username, name, i] of WORKERS.map((row, n) => [...row, n + 1])) {
        await client.query("INSERT INTO users(id,username,display_name,role,password_hash,must_change_password,created_at) VALUES($1,$2,$3,'employee',$4,TRUE,$5)", [id, username, name, makeHash(`${WORKER_PASSWORD_PREFIX}${i}`), stamp]);
        await client.query("INSERT INTO leave_balances(user_id,year,remaining_days,updated_at) VALUES($1,2026,$2,$3) ON CONFLICT(user_id,year) DO NOTHING", [id, INITIAL_LEAVE_BALANCES_2026[username] || 0, stamp]);
      }
    });
    return json({ ok: true, message: "Konfigurimi u ruajt. Tani mund të kyçesh." }, 201);
  } catch (error) { return fail(error.status || 500, error.status ? error.message : "Konfigurimi nuk u ruajt."); }
}

async function login(data) {
  const username = String(data.username || "").trim().toLowerCase();
  const password = data.password;
  const [user] = await query("SELECT * FROM users WHERE username=$1 AND active=TRUE", [username]);
  if (!user || typeof password !== "string" || !verifyHash(password, user.password_hash)) return fail(401, "Emri i përdoruesit ose fjalëkalimi nuk është i saktë.");
  // The account role determines the destination portal; clients do not choose a role.
  const token = randomBytes(32).toString("base64url"), created = now(), expires = Math.floor(Date.now() / 1000) + SESSION_TTL;
  await tx(async client => {
    await client.query("INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES($1,$2,$3,$4)", [sha256(token), user.id, expires, created]);
    await client.query("DELETE FROM sessions WHERE expires_at<$1", [Math.floor(Date.now() / 1000)]);
  });
  return json({ ok: true, role: user.role, mustChangePassword: Boolean(user.must_change_password), user: toUser(user) }, 200, { "Set-Cookie": setCookie(token) });
}
async function logout(request) {
  const token = parseCookies(request.headers.get("cookie"))[COOKIE];
  if (token) await query("DELETE FROM sessions WHERE token_hash=$1", [sha256(token)]);
  return json({ ok: true }, 200, { "Set-Cookie": clearCookie });
}
async function changePassword(request, data) {
  const auth = await requireUser(request, null, true);
  if (auth.error) return auth.error;
  const user = auth.user, current = data.currentPassword, next = data.newPassword;
  if (typeof current !== "string" || !verifyHash(current, user.password_hash)) return fail(400, "Fjalëkalimi aktual nuk është i saktë.");
  if (typeof next !== "string" || next.length < 10 || next.length > 128) return fail(400, "Fjalëkalimi i ri duhet të ketë 10–128 karaktere.");
  if (current === next) return fail(400, "Fjalëkalimi i ri duhet të jetë ndryshe.");
  const stamp = now();
  await tx(async client => {
    await client.query("UPDATE users SET password_hash=$1,must_change_password=FALSE WHERE id=$2", [makeHash(next), user.id]);
    await addAudit(client, user.id, "ndryshoi", "fjalëkalimin", user.id, null, "", stamp);
  });
  const [updated] = await query("SELECT * FROM users WHERE id=$1", [user.id]);
  return json({ ok: true, user: toUser(updated) });
}

function validDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}
async function createRequest(request, data) {
  const auth = await requireUser(request);
  if (auth.error) return auth.error;
  const user = auth.user, start = String(data.start || ""), end = String(data.end || ""), type = String(data.type || "").slice(0, 80), note = String(data.note || "").slice(0, 1000);
  const halfDayPeriod = data.halfDayPeriod === "morning" || data.halfDayPeriod === "afternoon" ? data.halfDayPeriod : null;
  if (!validDate(start) || !validDate(end)) return fail(400, "Zgjidh data të vlefshme.");
  if (end < start || start < new Date().toISOString().slice(0, 10) || !type || (data.halfDayPeriod && !halfDayPeriod) || (halfDayPeriod && start !== end)) return fail(400, "Periudha ose lloji i pushimit nuk është i vlefshëm.");
  const id = randomBytes(12).toString("base64url"), stamp = now();
  try {
    await tx(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [user.id]);
      const { rows } = await client.query(`SELECT 1 FROM leave_requests WHERE user_id=$1 AND status NOT IN ('declined','cancelled')
        AND start_date<=$2 AND end_date>=$3 LIMIT 1`, [user.id, end, start]);
      if (rows.length) { const error = new Error("Kjo periudhë përputhet me një kërkesë tjetër tënden."); error.status = 409; throw error; }
      await client.query(`INSERT INTO leave_requests(id,user_id,type,start_date,end_date,note,status,created_at,half_day_period)
        VALUES($1,$2,$3,$4,$5,$6,'pending',$7,$8)`, [id, user.id, type, start, end, note, stamp, halfDayPeriod]);
      await addAudit(client, user.id, "kërkoi", type, user.id, id, "", stamp);
    });
    return json({ ok: true, id }, 201);
  } catch (error) { return fail(error.status || 500, error.status ? error.message : "Kërkesa nuk u ruajt."); }
}

function validLeaveFields(data) {
  const start = String(data.start || ""), end = String(data.end || ""), type = String(data.type || "").trim().slice(0, 80), note = String(data.note || "").slice(0, 1000);
  const halfDayPeriod = data.halfDayPeriod === "morning" || data.halfDayPeriod === "afternoon" ? data.halfDayPeriod : null;
  if (!validDate(start) || !validDate(end) || end < start || start < new Date().toISOString().slice(0, 10) || !type || (data.halfDayPeriod && !halfDayPeriod) || (halfDayPeriod && start !== end)) return null;
  return { start, end, type, note, halfDayPeriod };
}
async function editPendingRequest(request, requestId, data) {
  const auth = await requireUser(request, ["employee"]);
  if (auth.error) return auth.error;
  const fields = validLeaveFields(data);
  if (!fields) return fail(400, "Kontrollo datat, llojin dhe zgjedhjen e gjysmëditës.");
  try {
    await tx(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [auth.user.id]);
      const { rows } = await client.query("SELECT * FROM leave_requests WHERE id=$1 FOR UPDATE", [requestId]);
      const req = rows[0];
      if (!req) { const error = new Error("Kërkesa nuk u gjet."); error.status = 404; throw error; }
      if (req.user_id !== auth.user.id) { const error = new Error("Mund të ndryshosh vetëm kërkesën tënde."); error.status = 403; throw error; }
      if (req.status !== "pending") { const error = new Error("Vetëm kërkesa në pritje mund të ndryshohet drejtpërdrejt."); error.status = 409; throw error; }
      const overlap = await client.query(`SELECT 1 FROM leave_requests WHERE user_id=$1 AND id<>$2 AND status NOT IN ('declined','cancelled') AND start_date<=$3 AND end_date>=$4 LIMIT 1`, [auth.user.id, requestId, fields.end, fields.start]);
      if (overlap.rows.length) { const error = new Error("Kjo periudhë përputhet me një kërkesë tjetër tënden."); error.status = 409; throw error; }
      const stamp = now();
      await client.query("UPDATE leave_requests SET type=$1,start_date=$2,end_date=$3,note=$4,half_day_period=$5 WHERE id=$6", [fields.type, fields.start, fields.end, fields.note, fields.halfDayPeriod, requestId]);
      await addAudit(client, auth.user.id, "ndryshoi kërkesën", fields.type, auth.user.id, requestId, "Kërkesa në pritje u përditësua.", stamp);
    });
    return json({ ok: true });
  } catch (error) { return fail(error.status || 500, error.status ? error.message : "Ndryshimi nuk u ruajt."); }
}
async function cancelPendingRequest(request, requestId) {
  const auth = await requireUser(request, ["employee"]);
  if (auth.error) return auth.error;
  try {
    await tx(async client => {
      const { rows } = await client.query("SELECT * FROM leave_requests WHERE id=$1 FOR UPDATE", [requestId]);
      const req = rows[0];
      if (!req) { const error = new Error("Kërkesa nuk u gjet."); error.status = 404; throw error; }
      if (req.user_id !== auth.user.id) { const error = new Error("Mund të anulosh vetëm kërkesën tënde."); error.status = 403; throw error; }
      if (req.status !== "pending") { const error = new Error("Kërkesa nuk është më në pritje."); error.status = 409; throw error; }
      const stamp = now();
      await client.query("UPDATE leave_requests SET status='cancelled',decided_at=$1,decided_by=$2,admin_comment='Tërhequr nga punëtori.' WHERE id=$3", [stamp, auth.user.id, requestId]);
      await addAudit(client, auth.user.id, "tërhoqi", req.type, auth.user.id, requestId, "Kërkesa në pritje u anulua nga punëtori.", stamp);
    });
    return json({ ok: true });
  } catch (error) { return fail(error.status || 500, error.status ? error.message : "Kërkesa nuk u anulua."); }
}
async function requestApprovedChange(request, requestId, data) {
  const auth = await requireUser(request, ["employee"]);
  if (auth.error) return auth.error;
  const action = data.action;
  if (!["edit", "cancel"].includes(action)) return fail(400, "Zgjidh ndryshim ose anulim.");
  const fields = action === "edit" ? validLeaveFields(data) : null;
  if (action === "edit" && !fields) return fail(400, "Kontrollo datat, llojin dhe zgjedhjen e gjysmëditës.");
  try {
    await tx(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [auth.user.id]);
      const { rows } = await client.query("SELECT * FROM leave_requests WHERE id=$1 FOR UPDATE", [requestId]);
      const req = rows[0];
      if (!req) { const error = new Error("Kërkesa nuk u gjet."); error.status = 404; throw error; }
      if (req.user_id !== auth.user.id) { const error = new Error("Mund të ndryshosh vetëm pushimin tënd."); error.status = 403; throw error; }
      if (req.status !== "approved") { const error = new Error("Vetëm pushimi i miratuar mund të dërgohet për ndryshim."); error.status = 409; throw error; }
      const pending = await client.query("SELECT 1 FROM leave_change_requests WHERE request_id=$1 AND status='pending'", [requestId]);
      if (pending.rows.length) { const error = new Error("Ky pushim tashmë ka kërkesë ndryshimi në pritje."); error.status = 409; throw error; }
      if (action === "edit") {
        const overlap = await client.query(`SELECT 1 FROM leave_requests WHERE user_id=$1 AND id<>$2 AND status NOT IN ('declined','cancelled') AND start_date<=$3 AND end_date>=$4 LIMIT 1`, [auth.user.id, requestId, fields.end, fields.start]);
        if (overlap.rows.length) { const error = new Error("Kjo periudhë përputhet me një kërkesë tjetër tënden."); error.status = 409; throw error; }
      }
      const id = randomBytes(12).toString("base64url"), stamp = now();
      await client.query(`INSERT INTO leave_change_requests(id,request_id,user_id,action,new_start_date,new_end_date,new_type,new_note,new_half_day_period,status,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10)`, [id, requestId, auth.user.id, action, fields?.start || null, fields?.end || null, fields?.type || null, fields?.note || null, fields?.halfDayPeriod || null, stamp]);
      await addAudit(client, auth.user.id, action === "cancel" ? "kërkoi anulimin e pushimit" : "kërkoi ndryshimin e pushimit", req.type, auth.user.id, requestId, "Kërkesa u dërgua te administratorët për miratim.", stamp);
    });
    return json({ ok: true });
  } catch (error) { return fail(error.status || 500, error.status ? error.message : "Kërkesa për ndryshim nuk u ruajt."); }
}
async function decideApprovedChange(request, requestId, data) {
  const auth = await requireUser(request, ["admin"]);
  if (auth.error) return auth.error;
  const decision = data.status;
  if (!["approved", "declined"].includes(decision)) return fail(400, "Zgjidh mirato ose refuzo.");
  const comment = String(data.comment || "").slice(0, 1000), stamp = now();
  let appliedChangeAction = null;
  try {
    await tx(async client => {
      const { rows } = await client.query("SELECT r.*,c.id AS change_id,c.action,c.new_start_date,c.new_end_date,c.new_type,c.new_note,c.new_half_day_period,c.status AS change_status FROM leave_requests r JOIN leave_change_requests c ON c.request_id=r.id WHERE r.id=$1 AND c.status='pending' FOR UPDATE OF r,c", [requestId]);
      const change = rows[0];
      if (!change) { const error = new Error("Kërkesa e ndryshimit nuk gjendet ose është shqyrtuar."); error.status = 409; throw error; }
      if (change.user_id === auth.user.id) { const error = new Error("Nuk mund ta vendosësh vetë kërkesën tënde."); error.status = 403; throw error; }
      appliedChangeAction = change.action;
      await client.query("UPDATE leave_change_requests SET status=$1,decided_at=$2,decided_by=$3,admin_comment=$4 WHERE id=$5", [decision, stamp, auth.user.id, comment, change.change_id]);
      if (decision === "approved" && change.action === "cancel") {
        await updateApprovedLeaveBalance(client, change, null);
        await client.query("UPDATE leave_requests SET status='cancelled',decided_at=$1,decided_by=$2,admin_comment=$3 WHERE id=$4", [stamp, auth.user.id, comment || "Anulimi u miratua.", requestId]);
      } else if (decision === "approved" && change.action === "edit") {
        const overlap = await client.query(`SELECT 1 FROM leave_requests WHERE user_id=$1 AND id<>$2 AND status NOT IN ('declined','cancelled') AND start_date<=$3 AND end_date>=$4 LIMIT 1`, [change.user_id, requestId, change.new_end_date, change.new_start_date]);
        if (overlap.rows.length) { const error = new Error("Ndryshimi nuk mund të miratohet, sepse datat përputhen me një pushim tjetër."); error.status = 409; throw error; }
        await updateApprovedLeaveBalance(client, change, { ...change, start_date: change.new_start_date, end_date: change.new_end_date, type: change.new_type, note: change.new_note, half_day_period: change.new_half_day_period });
        await client.query("UPDATE leave_requests SET type=$1,start_date=$2,end_date=$3,note=$4,half_day_period=$5,decided_at=$6,decided_by=$7,admin_comment=$8 WHERE id=$9", [change.new_type, change.new_start_date, change.new_end_date, change.new_note, change.new_half_day_period, stamp, auth.user.id, comment, requestId]);
      }
      const action = change.action === "cancel" ? (decision === "approved" ? "miratoi anulimin e pushimit" : "refuzoi anulimin e pushimit") : (decision === "approved" ? "miratoi ndryshimin e pushimit" : "refuzoi ndryshimin e pushimit");
      await addAudit(client, auth.user.id, action, change.new_type || change.type, change.user_id, requestId, comment, stamp);
    });
  } catch (error) { return fail(error.status || 500, error.status ? error.message : "Vendimi nuk u ruajt."); }
  const [req] = await query("SELECT status FROM leave_requests WHERE id=$1", [requestId]);
  const teamsSync = decision !== "approved" ? null : appliedChangeAction === "cancel" ? await removeTeamsCalendarEvents(requestId, auth.user.id) : appliedChangeAction === "edit" ? await updateTeamsCalendar(requestId, auth.user.id) : (req?.status === "approved" ? await syncTeamsCalendar(requestId, auth.user.id) : null);
  return json({ ok: true, teamsSync });
}

async function uploadAttachment(request, requestId) {
  const auth = await requireUser(request, ["employee"]);
  if (auth.error) return auth.error;
  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_ATTACHMENT_SIZE + 64_000) return fail(413, "Skedari duhet të jetë deri në 4 MB.");
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("multipart/form-data;")) return fail(400, "Formati i dokumentit nuk është i vlefshëm.");
  let file;
  try { file = (await request.formData()).get("file"); } catch { return fail(400, "Formati i dokumentit nuk është i vlefshëm."); }
  if (!file || typeof file.arrayBuffer !== "function" || !file.name) return fail(400, "Zgjidh një dokument për ngarkim.");
  if (file.size > MAX_ATTACHMENT_SIZE) return fail(413, "Skedari duhet të jetë deri në 4 MB.");
  if (!file.size) return fail(400, "Skedari është bosh.");
  const name = String(file.name).replaceAll("\\", "/").split("/").at(-1).replace(/[\r\n\x00-\x1f]/g, "").slice(0, 180) || "dokument";
  const extension = name.slice(name.lastIndexOf(".")).toLowerCase(), fileType = FILE_TYPES[extension];
  const bytes = Buffer.from(await file.arrayBuffer());
  if (!fileType || !fileType.valid(bytes)) return fail(400, "Lejohen vetëm dokumente PDF, JPG/JPEG ose PNG të vlefshme.");
  if (!attachmentKey()) return fail(503, "Ruajtja e sigurt e dokumenteve nuk është gati.");
  const id = randomBytes(18).toString("base64url"), storageName = `attachments/${randomBytes(24).toString("hex")}.bin`, stamp = now();
  let stored = false;
  try {
    await tx(async client => {
      const { rows } = await client.query("SELECT * FROM leave_requests WHERE id=$1 FOR UPDATE", [requestId]);
      const leave = rows[0];
      if (!leave) { const error = new Error("Kërkesa nuk u gjet."); error.status = 404; throw error; }
      if (leave.user_id !== auth.user.id) { const error = new Error("Mund të bashkëngjitësh dokument vetëm te kërkesa jote."); error.status = 403; throw error; }
      const existing = await client.query("SELECT 1 FROM attachments WHERE request_id=$1", [requestId]);
      if (existing.rows.length) { const error = new Error("Kjo kërkesë tashmë ka një dokument."); error.status = 409; throw error; }
      await blobStore().set(storageName, encryptFile(bytes), { metadata: { encrypted: "aes-256-gcm" }, onlyIfNew: true });
      stored = true;
      await client.query(`INSERT INTO attachments(id,request_id,uploader_id,original_name,content_type,size,storage_name,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [id, requestId, auth.user.id, name, fileType.mime, bytes.length, storageName, stamp]);
      await addAudit(client, auth.user.id, "bashkëngjiti dokumentin", "dokumentin mbështetës", auth.user.id, requestId, "Dokumenti u ruajt privatisht.", stamp);
    });
    return json({ ok: true, id }, 201);
  } catch (error) {
    if (stored) await blobStore().delete(storageName).catch(() => {});
    return fail(error.status || 500, error.status ? error.message : "Dokumenti nuk u ruajt. Provo përsëri.");
  }
}
async function downloadAttachment(request, attachmentId) {
  const auth = await requireUser(request);
  if (auth.error) return auth.error;
  const [attachment] = await query(`SELECT a.*, r.user_id AS owner_id FROM attachments a
    JOIN leave_requests r ON r.id=a.request_id WHERE a.id=$1`, [attachmentId]);
  if (!attachment) return fail(404, "Dokumenti nuk u gjet.");
  if (auth.user.role !== "admin" && attachment.owner_id !== auth.user.id) return fail(403, "Nuk ke leje ta shohësh këtë dokument.");
  if (!attachmentKey()) return fail(503, "Çelësi i dokumenteve nuk është i disponueshëm.");
  try {
    const encrypted = await blobStore().get(attachment.storage_name, { type: "arrayBuffer", consistency: "strong" });
    if (!encrypted) return fail(404, "Dokumenti nuk u gjet.");
    const bytes = decryptFile(Buffer.from(encrypted));
    const fallback = attachment.original_name.replace(/[^\x20-\x7E]/g, "").replace(/["\\]/g, "_").trim().slice(0, 100) || "dokument";
    const disposition = `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(attachment.original_name)}`;
    return response(bytes, 200, { "Content-Type": attachment.content_type, "Content-Length": String(bytes.length), "Content-Disposition": disposition });
  } catch { return fail(500, "Dokumenti nuk mund të lexohet. Kontrollo çelësin e ruajtur."); }
}

async function decide(request, requestId, data) {
  const auth = await requireUser(request, ["admin"]);
  if (auth.error) return auth.error;
  const admin = auth.user, decision = data.status;
  if (!["approved", "declined"].includes(decision)) return fail(400, "Zgjidh mirato ose refuzo.");
  const comment = String(data.comment || "").slice(0, 1000), stamp = now();
  try {
    await tx(async client => {
      const { rows } = await client.query("SELECT * FROM leave_requests WHERE id=$1 FOR UPDATE", [requestId]);
      const req = rows[0];
      if (!req) { const error = new Error("Kërkesa nuk u gjet."); error.status = 404; throw error; }
      if (req.status !== "pending") { const error = new Error("Kjo kërkesë është shqyrtuar tashmë."); error.status = 409; throw error; }
      if (req.user_id === admin.id) { const error = new Error("Nuk mund ta vendosësh vetë kërkesën tënde."); error.status = 403; throw error; }
      const verb = decision === "approved" ? "miratoi" : "refuzoi";
      const result = await client.query("UPDATE leave_requests SET status=$1,decided_at=$2,decided_by=$3,admin_comment=$4 WHERE id=$5 AND status='pending'", [decision, stamp, admin.id, comment, requestId]);
      if (result.rowCount !== 1) { const error = new Error("Kjo kërkesë është shqyrtuar tashmë."); error.status = 409; throw error; }
      if (decision === "approved") await recordLeaveBalanceUsage(client, req);
      await addAudit(client, admin.id, verb, req.type, req.user_id, requestId, comment, stamp);
    });
  } catch (error) { return fail(error.status || 500, error.status ? error.message : "Vendimi nuk u ruajt."); }
  const teamsSync = decision === "approved" ? await syncTeamsCalendar(requestId, admin.id) : null;
  return json({ ok: true, teamsSync });
}
async function retryTeamsSync(request, requestId) {
  const auth = await requireUser(request, ["admin"]);
  if (auth.error) return auth.error;
  const [req] = await query("SELECT status,end_date FROM leave_requests WHERE id=$1", [requestId]);
  if (!req) return fail(404, "Kërkesa nuk u gjet.");
  if (req.status !== "approved") return fail(409, "Në Teams sinkronizohen vetëm pushimet e miratuara.");
  if (req.end_date < new Date().toISOString().slice(0, 10)) return fail(409, "Në Teams sinkronizohen vetëm pushimet aktuale ose të ardhshme.");
  return json({ ok: true, teamsSync: await syncTeamsCalendar(requestId, auth.user.id) });
}

async function createUser(request, data) {
  const auth = await requireUser(request, ["admin"]);
  if (auth.error) return auth.error;
  if (!/^[\x21-\x7e]{10,100}$/.test(WORKER_PASSWORD_PREFIX)) return fail(503, "Konfigurimi i fjalëkalimeve fillestare mungon në hostim.");
  const admin = auth.user, name = String(data.name || "").trim().slice(0, 100);
  if (!name) return fail(400, "Plotëso emrin e punëtorit.");
  try {
    const created = await tx(async client => {
      await client.query("SELECT pg_advisory_xact_lock(192005)");
      const { rows } = await client.query("SELECT COUNT(*)::int AS count FROM users WHERE role='employee'");
      const number = Number(rows[0].count) + 1;
      let username = name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[ëË]/g, "e").replace(/[çÇ]/g, "c").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 28);
      if (!username) { const error = new Error("Emri duhet të përmbajë shkronja ose numra për username-in."); error.status = 400; throw error; }
      const exists = await client.query("SELECT 1 FROM users WHERE username=$1", [username]);
      if (exists.rows.length) username = `${username}-e${number}`;
      const id = `u_${randomBytes(8).toString("hex")}`, stamp = now();
      await client.query(`INSERT INTO users(id,username,display_name,role,password_hash,must_change_password,created_at)
        VALUES($1,$2,$3,'employee',$4,TRUE,$5)`, [id, username, name, makeHash(`${WORKER_PASSWORD_PREFIX}${number}`), stamp]);
      await ensureLeaveBalance(client, id, leaveYearNow());
      await addAudit(client, admin.id, "shtoi punëtorin", name, id, null, "", stamp);
      return { id, username, password: `${WORKER_PASSWORD_PREFIX}${number}` };
    });
    return json({ ok: true, ...created }, 201);
  } catch (error) { return fail(error.status || (error.code === "23505" ? 409 : 500), error.status ? error.message : "Nuk u krijua llogaria."); }
}
async function updateUser(request, userId, data) {
  const auth = await requireUser(request, ["admin"]);
  if (auth.error) return auth.error;
  const name = String(data.name || "").trim().slice(0, 100);
  if (!name) return fail(400, "Emri nuk mund të jetë bosh.");
  try {
    const outcome = await tx(async client => {
      const { rows } = await client.query("SELECT * FROM users WHERE id=$1 AND role='employee' FOR UPDATE", [userId]);
      const target = rows[0];
      if (!target) { const error = new Error("Punëtori nuk u gjet."); error.status = 404; throw error; }
      if (target.display_name !== name) {
        const stamp = now();
        await client.query("UPDATE users SET display_name=$1 WHERE id=$2", [name, userId]);
        await addAudit(client, auth.user.id, "ndryshoi emrin e punëtorit", name, userId, null, `nga ${target.display_name} në ${name}`, stamp);
      }
      return true;
    });
    return json({ ok: outcome });
  } catch (error) { return fail(error.status || 500, error.status ? error.message : "Emri nuk u ruajt."); }
}
async function setUserLeaveBalance(request, userId, data) {
  const auth = await requireUser(request, ["admin"]);
  if (auth.error) return auth.error;
  const days = Number(data.days), year = Number(data.year || leaveYearNow());
  if (!Number.isInteger(year) || year < leaveYearNow() || year > leaveYearNow() + 1) return fail(400, "Zgjidh vitin aktual ose vitin vijues.");
  if (!Number.isFinite(days) || days < 0 || days > 365 || Math.round(days * 2) !== days * 2) return fail(400, "Bilanci duhet të jetë nga 0 deri në 365, me hapa prej gjysmë dite.");
  try {
    await tx(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [userId]);
      const { rows } = await client.query("SELECT * FROM users WHERE id=$1 AND role='employee' FOR UPDATE", [userId]);
      const target = rows[0];
      if (!target) { const error = new Error("Punëtori nuk u gjet."); error.status = 404; throw error; }
      const row = await ensureLeaveBalance(client, userId, year);
      const oldCarry = row.carryover_expires_on && now().slice(0, 10) <= row.carryover_expires_on ? Math.max(0, Number(row.carryover_days) || 0) : 0;
      const nextCarry = Math.min(oldCarry, days), nextRemaining = days - nextCarry, stamp = now();
      await client.query("UPDATE leave_balances SET remaining_days=$1,carryover_days=$2,updated_at=$3,updated_by=$4 WHERE user_id=$5 AND year=$6", [nextRemaining, nextCarry, stamp, auth.user.id, userId, year]);
      await addAudit(client, auth.user.id, "ndryshoi bilancin e pushimeve", target.display_name, userId, null, `${year}: ${Number(row.remaining_days) + oldCarry} → ${days} ditë`, stamp);
    });
    return json({ ok: true });
  } catch (error) { return fail(error.status || 500, error.status ? error.message : "Bilanci nuk u ruajt."); }
}
async function updateMyProfile(request, data) {
  const auth = await requireUser(request);
  if (auth.error) return auth.error;
  const name = String(data.name || "").trim().slice(0, 100);
  if (!name) return fail(400, "Emri nuk mund të jetë bosh.");
  try {
    await tx(async client => {
      const { rows } = await client.query("SELECT display_name FROM users WHERE id=$1 FOR UPDATE", [auth.user.id]);
      const oldName = rows[0]?.display_name;
      if (!oldName) { const error = new Error("Llogaria nuk u gjet."); error.status = 404; throw error; }
      if (oldName !== name) {
        const stamp = now();
        await client.query("UPDATE users SET display_name=$1 WHERE id=$2", [name, auth.user.id]);
        await addAudit(client, auth.user.id, "ndryshoi emrin e vet", name, auth.user.id, null, `nga ${oldName} në ${name}`, stamp);
      }
    });
    const [updated] = await query("SELECT * FROM users WHERE id=$1", [auth.user.id]);
    return json({ ok: true, user: toUser(updated) });
  } catch (error) { return fail(error.status || 500, error.status ? error.message : "Emri nuk u ruajt."); }
}
async function uploadProfilePhoto(request) {
  const auth = await requireUser(request);
  if (auth.error) return auth.error;
  if (Number(request.headers.get("content-length") || 0) > MAX_PROFILE_PHOTO_SIZE + 32_000) return fail(413, "Fotografia duhet të jetë deri në 2 MB.");
  let file;
  try { file = (await request.formData()).get("photo"); } catch { return fail(400, "Formati i fotografisë nuk është i vlefshëm."); }
  if (!file || typeof file.arrayBuffer !== "function" || file.size < 1) return fail(400, "Zgjidh një fotografi.");
  if (file.size > MAX_PROFILE_PHOTO_SIZE) return fail(413, "Fotografia duhet të jetë deri në 2 MB.");
  const bytes = Buffer.from(await file.arrayBuffer());
  let contentType = "";
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) contentType = "image/png";
  else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) contentType = "image/jpeg";
  else return fail(400, "Lejohen vetëm fotografi PNG ose JPG.");
  if (!attachmentKey()) return fail(503, "Ruajtja e sigurt e fotografisë nuk është gati.");
  const storageName = `profiles/${auth.user.id}/${randomBytes(24).toString("hex")}.bin`, stamp = now();
  let stored = false, previous = "";
  try {
    await tx(async client => {
      const { rows } = await client.query("SELECT profile_photo_storage_name FROM users WHERE id=$1 FOR UPDATE", [auth.user.id]);
      if (!rows[0]) { const error = new Error("Llogaria nuk u gjet."); error.status = 404; throw error; }
      previous = rows[0].profile_photo_storage_name || "";
      await blobStore().set(storageName, encryptFile(bytes), { metadata: { encrypted: "aes-256-gcm", kind: "profile-photo" }, onlyIfNew: true });
      stored = true;
      await client.query("UPDATE users SET profile_photo_storage_name=$1,profile_photo_content_type=$2,profile_photo_updated_at=$3 WHERE id=$4", [storageName, contentType, stamp, auth.user.id]);
      await addAudit(client, auth.user.id, "ndryshoi fotografinë", "fotografinë e profilit", auth.user.id, null, "Fotografia u ruajt privatisht.", stamp);
    });
    if (previous) await blobStore().delete(previous).catch(() => {});
    return json({ ok: true, photoUpdatedAt: stamp });
  } catch (error) {
    if (stored) await blobStore().delete(storageName).catch(() => {});
    return fail(error.status || 500, error.status ? error.message : "Fotografia nuk u ruajt.");
  }
}
async function getProfilePhoto(request, userId) {
  const auth = await requireUser(request);
  if (auth.error) return auth.error;
  if (auth.user.role !== "admin" && auth.user.id !== userId) return fail(403, "Nuk ke leje ta shohësh këtë fotografi.");
  const [profile] = await query("SELECT profile_photo_storage_name,profile_photo_content_type FROM users WHERE id=$1 AND active=TRUE", [userId]);
  if (!profile?.profile_photo_storage_name) return fail(404, "Fotografia nuk u gjet.");
  try {
    const encrypted = await blobStore().get(profile.profile_photo_storage_name, { type: "arrayBuffer", consistency: "strong" });
    if (!encrypted) return fail(404, "Fotografia nuk u gjet.");
    const bytes = decryptFile(Buffer.from(encrypted));
    return response(bytes, 200, { "Content-Type": profile.profile_photo_content_type || "image/jpeg", "Content-Length": String(bytes.length), "Cache-Control": "private, no-store" });
  } catch { return fail(500, "Fotografia nuk mund të lexohet."); }
}
async function setUserActive(request, userId, active) {
  const auth = await requireUser(request, ["admin"]);
  if (auth.error) return auth.error;
  try {
    await tx(async client => {
      const { rows } = await client.query("SELECT * FROM users WHERE id=$1 AND role='employee' FOR UPDATE", [userId]);
      const target = rows[0];
      if (!target) { const error = new Error("Punëtori nuk u gjet."); error.status = 404; throw error; }
      if (Boolean(target.active) === active) return;
      const stamp = now(), action = active ? "riaktivizoi llogarinë" : "çaktivizoi llogarinë";
      await client.query("UPDATE users SET active=$1 WHERE id=$2", [active, userId]);
      if (!active) await client.query("DELETE FROM sessions WHERE user_id=$1", [userId]);
      await addAudit(client, auth.user.id, action, target.display_name, userId, null, active ? "Qasja u rikthye." : "Qasja u hoq; historiku u ruajt.", stamp);
    });
    return json({ ok: true });
  } catch (error) { return fail(error.status || 500, error.status ? error.message : "Ndryshimi i llogarisë dështoi."); }
}

function pathFor(request) {
  const path = new URL(request.url).pathname;
  return path.replace(/^\/.netlify\/functions\/api(?=\/|$)/, "") || "/";
}

export default async function handler(request) {
  const path = pathFor(request), method = request.method.toUpperCase();
  try {
    if (path === "/api/status" && method === "GET") return await getStatus();
    if (path === "/api/me" && method === "GET") {
      const user = await currentUser(request);
      return user ? json({ user: toUser(user) }) : fail(401, "Nuk je i kyçur.");
    }
    if (path === "/api/snapshot" && method === "GET") return await getSnapshot(request);
    if (path.startsWith("/api/attachments/") && method === "GET") return await downloadAttachment(request, decodeURIComponent(path.split("/").at(-1)));
    const photo = path.match(/^\/api\/users\/([^/]+)\/photo$/);
    if (photo && method === "GET") return await getProfilePhoto(request, decodeURIComponent(photo[1]));
    if (method === "POST" && path === "/api/me/photo") {
      const originError = checkOrigin(request); return originError || await uploadProfilePhoto(request);
    }
    if (method === "POST" && path.startsWith("/api/requests/") && path.endsWith("/attachment")) {
      const id = decodeURIComponent(path.split("/")[3] || "");
      if (!id) return fail(404, "Kërkesa nuk u gjet.");
      const originError = checkOrigin(request); return originError || await uploadAttachment(request, id);
    }
    if (["POST", "PATCH"].includes(method)) {
      const originError = checkOrigin(request); if (originError) return originError;
      let data;
      try { data = await readJson(request); } catch (error) { return fail(400, error instanceof SyntaxError ? "Formati i kërkesës nuk është i vlefshëm." : error.message); }
      if (method === "POST" && path === "/api/setup") return await setupAccounts(data);
      if (method === "POST" && path === "/api/login") return await login(data);
      if (method === "POST" && path === "/api/logout") return await logout(request);
      if (method === "POST" && path === "/api/password") return await changePassword(request, data);
      if (method === "POST" && path === "/api/requests") return await createRequest(request, data);
      if (method === "PATCH" && path === "/api/me/profile") return await updateMyProfile(request, data);
      const cancelRequest = path.match(/^\/api\/requests\/([^/]+)\/cancel$/);
      if (method === "POST" && cancelRequest) return await cancelPendingRequest(request, decodeURIComponent(cancelRequest[1]));
      const changesRequest = path.match(/^\/api\/requests\/([^/]+)\/changes$/);
      if (method === "POST" && changesRequest) return await requestApprovedChange(request, decodeURIComponent(changesRequest[1]), data);
      const changeDecision = path.match(/^\/api\/requests\/([^/]+)\/change-decision$/);
      if (method === "POST" && changeDecision) return await decideApprovedChange(request, decodeURIComponent(changeDecision[1]), data);
      const editRequest = path.match(/^\/api\/requests\/([^/]+)$/);
      if (method === "PATCH" && editRequest) return await editPendingRequest(request, decodeURIComponent(editRequest[1]), data);
      const decision = path.match(/^\/api\/requests\/([^/]+)\/decision$/);
      if (method === "POST" && decision) return await decide(request, decodeURIComponent(decision[1]), data);
      const teams = path.match(/^\/api\/requests\/([^/]+)\/teams-sync$/);
      if (method === "POST" && teams) return await retryTeamsSync(request, decodeURIComponent(teams[1]));
      if (method === "POST" && path === "/api/users") return await createUser(request, data);
      const userStatus = path.match(/^\/api\/users\/([^/]+)\/(deactivate|restore)$/);
      if (method === "POST" && userStatus) return await setUserActive(request, decodeURIComponent(userStatus[1]), userStatus[2] === "restore");
      const userBalance = path.match(/^\/api\/users\/([^/]+)\/leave-balance$/);
      if (method === "PATCH" && userBalance) return await setUserLeaveBalance(request, decodeURIComponent(userBalance[1]), data);
      const userUpdate = path.match(/^\/api\/users\/([^/]+)$/);
      if (method === "PATCH" && userUpdate) return await updateUser(request, decodeURIComponent(userUpdate[1]), data);
    }
    return fail(404, "Kërkesa nuk u gjet.");
  } catch (error) {
    console.error("ILLYRICOM API error:", error?.name || "Error", error?.message || "unknown");
    if (error?.message === "attachment_key_missing") return fail(503, "Çelësi i dokumenteve nuk është i konfiguruar në Netlify.");
    return fail(500, "Kërkesa nuk u përfundua. Kontrollo konfigurimin e backend-it dhe provo përsëri.");
  }
}
