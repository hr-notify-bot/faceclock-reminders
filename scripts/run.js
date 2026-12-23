var admin = require("firebase-admin");

var TOKEN = process.env.TELEGRAM_BOT_TOKEN;
var serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);

admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
var db = admin.firestore();

var THAI_OFFSET_MS = 7 * 60 * 60 * 1000;
// Two separate reminders per event: one before the deadline, one after (if still not done).
// Each window is wide so a delayed/jittery GitHub Actions run still catches it
// (dedup via the telegramReminders collection means each type only ever sends once per event per day).
var BEFORE_LEAD_MIN = 10; // "before" window starts this many minutes before the deadline, ends at the deadline
var AFTER_TAIL_MIN = 5;   // "after" window starts at the deadline, ends this many minutes after it

function pad2(n){ return (n < 10 ? "0" : "") + n; }

function nowThai(){
  return new Date(Date.now() + THAI_OFFSET_MS);
}

function todayISO(){
  var d = nowThai();
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
}

function nowMinutes(){
  var d = nowThai();
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

async function tgCall(method, params){
  var res = await fetch("https://api.telegram.org/bot" + TOKEN + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params || {})
  });
  var json = await res.json();
  if(!json.ok) console.error(method, "failed:", JSON.stringify(json));
  return json;
}

// ข้อความถามผู้ช่วย HR ที่เก็บได้ในรอบนี้ (ตอบท้ายรอบใน assistant.js หลังงานแจ้งเตือนเสร็จ)
var assistantQuestions = [];

// เชื่อม Telegram ด้วยรหัสลับจากเว็บ (telegramLinks/{รหัส}) ใช้ได้ครั้งเดียว ภายใน 10 นาทีนับถึงเวลาที่กด Start
// คืนข้อมูลพนักงานถ้าเชื่อมสำเร็จ หรือ null ถ้ารหัสใช้ไม่ได้ (รวมถึงลิงก์แบบเก่าที่ใช้รหัสพนักงาน)
var LINK_TTL_MS = 10 * 60 * 1000;
async function linkTelegram(code, msg){
  if(!/^[0-9a-f]{48}$/.test(code)) return null;
  var linkRef = db.collection("telegramLinks").doc(code);
  return await db.runTransaction(async function(tx){
    var link = await tx.get(linkRef);
    if(!link.exists) return null;
    var d = link.data(), empRef = db.collection("employees").doc(d.empId), emp = await tx.get(empRef);
    tx.delete(linkRef);
    if(!emp.exists || emp.data().active === false || msg.date * 1000 > d.createdAt.toMillis() + LINK_TTL_MS) return null;
    // linked = บัญชีที่ยืนยันด้วยรหัสลับแล้ว ผู้ช่วย HR เชื่อเฉพาะบัญชีในนี้
    var linked = {}; linked[d.empId] = msg.chat.id;
    tx.update(empRef, { telegramChatId: msg.chat.id });
    tx.set(db.collection("system").doc("telegramAssistant"), { linked: linked }, { merge: true });
    return emp.data();
  });
}
// ลบรหัสที่ไม่มีใครใช้ (เผื่อ 1 วัน เพราะบอทอาจอ่านข้อความช้า)
async function cleanOldLinks(){
  var old = await db.collection("telegramLinks").where("createdAt", "<", new Date(Date.now() - 24 * 60 * 60 * 1000)).limit(20).get();
  await Promise.all(old.docs.map(function(d){ return d.ref.delete(); }));
}

async function processRegistrations(){
  var stateRef = db.collection("system").doc("telegramState");
  var stateDoc = await stateRef.get();
  var lastUpdateId = stateDoc.exists ? (stateDoc.data().lastUpdateId || 0) : 0;

  var result = await tgCall("getUpdates", { offset: lastUpdateId + 1, timeout: 0 });
  if(!result.ok) return;
  var updates = result.result || [];
  var maxId = lastUpdateId;

  for(var i = 0; i < updates.length; i++){
    var upd = updates[i];
    maxId = Math.max(maxId, upd.update_id);
    var msg = upd.message;
    if(!msg || !msg.text) continue;
    var m = msg.text.trim().match(/^\/start(?:@\S+)?\s+(\S+)/);
    if(!m){
      if(msg.chat.type === "private" && msg.from && msg.text.trim() && msg.text.trim().charAt(0) !== "/") assistantQuestions.push({ updateId: upd.update_id, chatId: msg.chat.id, fromId: msg.from.id, text: msg.text.trim() });
      continue;
    }
    var chatId = msg.chat.id, emp = null;
    if(msg.chat.type !== "private") continue; // เชื่อมได้เฉพาะแชทส่วนตัว
    // log สาธารณะ: ห้ามพิมพ์ข้อความ error เพราะอาจมีรหัสลับอยู่ในนั้น
    try{ emp = await linkTelegram(m[1], msg); }catch(e){ console.error("link error", e && e.code); }
    if(emp){
      await tgCall("sendMessage", {
        chat_id: chatId,
        text: "เชื่อมต่อสำเร็จ! ✅\nคุณ (" + (emp.nickname || emp.name) + ") จะได้รับแจ้งเตือนก่อนเข้า-ออกงาน 5 นาทีจากบอทนี้ครับ"
      });
    } else {
      await tgCall("sendMessage", {
        chat_id: chatId,
        text: "ลิงก์นี้ใช้ไม่ได้แล้ว (ใช้ได้ครั้งเดียวภายใน 10 นาที)\nกรุณาเข้าเว็บ hr.betafit.co.th กดรูปมุมขวาบน แล้วกดเชื่อม Telegram ใหม่อีกครั้งครับ"
      });
    }
  }

  if(maxId !== lastUpdateId){
    await stateRef.set({ lastUpdateId: maxId }, { merge: true });
  }
  try{ await cleanOldLinks(); }catch(e){ console.error("link cleanup error", e && e.code); }
}

function effectiveShift(emp, overridesByKey, dateISO){
  var o = overridesByKey[emp.id + "_" + dateISO];
  return {
    winStart: (o && o.winStart != null) ? o.winStart : emp.winStart,
    winEnd: (o && o.winEnd != null) ? o.winEnd : emp.winEnd,
    reqHours: (o && o.reqHours != null) ? o.reqHours : emp.reqHours,
    overridden: !!o
  };
}

// ลาครึ่งวัน (2026-12-11) — กติกาเดียวกับแอป isHalfLeaveDoc(): half เป็น "เช้า"/"บ่าย" และวันเดียว (start===end)
// ใบที่ไม่ผ่านกติกานี้ (เช่นใบหลายวันที่ใส่ half มา) ถือเป็นลาเต็มวันตามเดิม
var HALF_PARTS = { "เช้า": 1, "บ่าย": 1 };
function isHalfLeaveDoc(l){ return !!(l && HALF_PARTS[l.half] && l.start && l.start === l.end); }
// ครึ่งกะเป็นนาที (ชม.ทำงาน/2) — ใช้เลื่อนเวลาเตือนเข้างานของคนลาครึ่งเช้า แบบเดียวกับเส้นสายในแอป
function halfShiftMin(eff){ return Math.round((eff.reqHours || 8) * 60 / 2); }

// Mirrors the main app's isDayOff(emp, d) (faceclock-firebase.html) — a day is off when an explicit
// shiftOverride says so, else when it's a company holiday, else when it matches the employee's weekly
// daysOff, else (no daysOff configured) when it's a weekend. Needed so reminders don't fire on days the
// employee isn't expected to work at all — date-only math, no local timezone dependency (dateISO is
// already Thai-calendar-aligned via todayISO()).
function weekdayOf(dateISO){
  var p = dateISO.split("-");
  return new Date(Date.UTC(+p[0], +p[1]-1, +p[2])).getUTCDay();
}
function isDayOff(emp, dateISO, overridesByKey, holidaySet){
  var o = overridesByKey[emp.id + "_" + dateISO];
  if(o && o.dayType === "off") return true;
  if(o && o.dayType === "work") return false;
  if(holidaySet[dateISO]) return true;
  if(emp.daysOff && emp.daysOff.length) return emp.daysOff.indexOf(weekdayOf(dateISO)) !== -1;
  var w = weekdayOf(dateISO);
  return w === 0 || w === 6;
}

async function processReminders(empSnap){
  var date = todayISO();
  var nowMin = nowMinutes();

  var results = await Promise.all([
    db.collection("shiftOverrides").where("date", "==", date).get(),
    db.collection("attendance").where("date", "==", date).get(),
    db.collection("telegramReminders").where("date", "==", date).get(),
    // only today matters here (holidaySet is checked for `date` only) — reading the whole collection every run cost one read per holiday
    db.collection("holidays").where("date", "==", date).get(),
    // ใบลาที่ยังไม่หมดช่วงลา (end >= วันนี้) — single-field query ไม่ต้องสร้าง index; กรองอนุมัติแล้ว + start <= วันนี้ ในโค้ด
    db.collection("leaves").where("end", ">=", date).get()
  ]);
  var overSnap = results[0], attSnap = results[1], remindedSnap = results[2], holidaySnap = results[3], leaveSnap = results[4];
  // คนที่ลาวันนี้ (ใบลาอนุมัติแล้ว) — ไม่ต้องเตือนสแกน และไม่นับว่าขาดสแกน (เดิมไม่ได้เช็ค ทำให้คนลาโดนเตือนทุกวัน)
  // ใบลาครึ่งวัน → halfToday[empId] = "เช้า"/"บ่าย" (ไม่ข้ามทั้งวัน) · ใบเต็มวันมาก่อนเสมอ
  var onLeaveToday = {}, halfToday = {};
  leaveSnap.forEach(function(doc){
    var l = doc.data();
    if(!(l.status === "อนุมัติแล้ว" && l.start <= date && date <= l.end)) return;
    if(isHalfLeaveDoc(l)) halfToday[l.empId] = l.half;
    else onLeaveToday[l.empId] = true;
  });

  var empById = {};
  empSnap.forEach(function(doc){ empById[doc.id] = Object.assign({ id: doc.id }, doc.data()); });

  var overridesByKey = {};
  overSnap.forEach(function(doc){
    var o = doc.data();
    overridesByKey[o.empId + "_" + o.date] = o;
  });

  var holidaySet = {};
  holidaySnap.forEach(function(doc){ holidaySet[doc.data().date] = true; });

  var attByEmp = {};
  attSnap.forEach(function(doc){
    var a = doc.data();
    attByEmp[a.empId] = a;
  });

  var reminded = {};
  remindedSnap.forEach(function(doc){
    var r = doc.data();
    reminded[r.empId + "_" + r.type] = true;
  });

  var jobs = [];

  // CC_UIDS (owner + both CEOs, defined below) gets ONE consolidated alert per run listing anyone
  // who's actually missed a scan (the "_after" — deadline-passed — reminders only, not the "_before"
  // heads-up ones, since those aren't a problem yet). Silent when nobody missed anything: replaced
  // a per-employee-per-reminder CC (up to 4 messages × every employee × every day) that was both too
  // noisy to be useful and added to the Firestore read-quota overage.
  var missed = [];
  function remind(emp, type, text){
    if(reminded[emp.id + "_" + type]) return;
    jobs.push(
      tgCall("sendMessage", { chat_id: emp.telegramChatId, text: text }).then(function(){
        return db.collection("telegramReminders").add({ empId: emp.id, date: date, type: type, sentAt: new Date().toISOString() });
      })
    );
    if(type === "in_after") missed.push((emp.nickname || emp.name) + " (ยังไม่สแกนเข้างาน)");
    if(type === "out_after") missed.push((emp.nickname || emp.name) + " (ยังไม่สแกนออกงาน)");
  }

  empSnap.forEach(function(empDoc){
    var emp = empById[empDoc.id];
    if(emp.active === false) return;
    if(!emp.telegramChatId) return;
    if(emp.role === "ceo") return; // CEO is the owner — not expected to clock in/out, so no personal shift reminders
    if(emp.dailyOnly && !overridesByKey[emp.id + "_" + date]) return; // no shift set today, nothing to remind about
    if(isDayOff(emp, date, overridesByKey, holidaySet)) return; // today is this employee's day off, nothing to remind about
    if(onLeaveToday[emp.id]) return; // on an approved leave today — not expected to scan

    var eff = effectiveShift(emp, overridesByKey, date);
    var rec = attByEmp[emp.id];
    var checkinLimit = emp.shift === "fixed" ? eff.winStart : eff.winEnd;
    // ลาครึ่งวัน: จากใบลาที่อนุมัติแล้ว หรือที่แอดมินบันทึกแทนใน attendance (halfLeave/halfPart)
    var half = halfToday[emp.id] || (rec && rec.halfLeave && HALF_PARTS[rec.halfPart] ? rec.halfPart : null);
    // ลาครึ่งเช้า → เตือนเข้างานตอนครึ่งกะ (เส้นเดิม + ชม.ทำงาน/2)
    if(half === "เช้า" && checkinLimit != null) checkinLimit += halfShiftMin(eff);

    // check-in reminders (only while not checked in yet today)
    if((!rec || !rec.checkIn) && checkinLimit != null){
      if(nowMin >= checkinLimit - BEFORE_LEAD_MIN && nowMin < checkinLimit){
        remind(emp, "in_before", "⏰ ใกล้ถึงเวลาเข้างานแล้วนะครับ อย่าลืมสแกนหน้าเข้างาน!");
      }
      if(nowMin > checkinLimit && nowMin <= checkinLimit + AFTER_TAIL_MIN){
        remind(emp, "in_after", "⚠️ เลยเวลาเข้างานแล้วนะครับ ยังไม่เห็นสแกนเข้างานเลย รีบสแกนด้วยนะครับ!");
      }
    }

    // check-out reminders (only for fixed-schedule shifts; flex shifts have no fixed checkout deadline)
    // ลาครึ่งบ่าย → ไม่เตือนสแกนออก (กลับตั้งแต่ครึ่งกะ)
    if(half !== "บ่าย" && emp.shift === "fixed" && rec && rec.checkIn && !rec.checkOut && eff.winEnd != null){
      if(nowMin >= eff.winEnd - BEFORE_LEAD_MIN && nowMin < eff.winEnd){
        remind(emp, "out_before", "⏰ ใกล้ถึงเวลาเลิกงานแล้วนะครับ อย่าลืมสแกนหน้าออกงาน!");
      }
      if(nowMin > eff.winEnd && nowMin <= eff.winEnd + AFTER_TAIL_MIN){
        remind(emp, "out_after", "⚠️ เลยเวลาเลิกงานแล้วนะครับ ยังไม่เห็นสแกนออกงานเลย อย่าลืมสแกนด้วยนะครับ!");
      }
    }
  });

  if(missed.length){
    var missedText = "⚠️ มีพนักงานยังไม่ได้สแกนหน้า:\n- " + missed.join("\n- ");
    // Owner + both CEOs (CC_UIDS) plus every connected HR-role employee — deduped so nobody who's
    // in both lists gets it twice.
    var missedTargets = CC_UIDS.slice();
    empSnap.forEach(function(doc){ if(doc.data().role === "hr") missedTargets.push(doc.id); });
    var sentTo = {};
    missedTargets.forEach(function(uid){
      if(sentTo[uid]) return;
      sentTo[uid] = true;
      var cc = empById[uid];
      if(!cc || !cc.telegramChatId) return;
      jobs.push(tgCall("sendMessage", { chat_id: cc.telegramChatId, text: missedText }));
    });
  }

  await Promise.all(jobs);
}

var HR_ROLES = { hr: 1, admin: 1, ceo: 1 };
// Everyone who gets a CC copy of every approval-chain stage (leave/swap/self-swap), regardless of
// whether they're the direct approver at that stage — the original owner plus both CEO accounts.
var CC_UIDS = ["DRcDoZia2uQmxvYXN5cM61JX5h23", "ExsAKxYnBDbxPnOjIskDCkUmh0x2", "UsPXNk2TjLhD4uWZa5jYGyDJtCm2"];

// Approval-chain marks (user asked 2026-12-14): every leave / self-swap / OT message shows each stage
// with ✅ / ⏳ / ❌ / ➖. The app doesn't record WHO pressed approve, so the stages are inferred from
// status + whether the requester has a supervisorId (user chose "ดูจากสถานะ"): reaching
// "รออนุมัติ (HR)" with a supervisor = the team lead approved. On "ไม่อนุมัติ" we can't tell which
// stage rejected, so it's one ❌ line.
function approvalChainLines(status, requester, empById){
  var sup = requester && requester.supervisorId ? empById[requester.supervisorId] : null;
  var supLabel = sup ? ("หัวหน้าทีม (" + (sup.nickname || sup.name || "-") + ")") : null;
  if(status === "ไม่อนุมัติ") return "❌ ไม่อนุมัติ";
  var lead, hr;
  if(!supLabel) lead = "➖ ไม่มีหัวหน้าทีม — ส่งตรงถึง HR";
  else if(status === "รออนุมัติ (หัวหน้าทีม)") lead = "⏳ " + supLabel + ": รออนุมัติ";
  else lead = "✅ " + supLabel + ": อนุมัติแล้ว";
  if(status === "อนุมัติแล้ว") hr = "✅ HR: อนุมัติแล้ว";
  else if(status === "รออนุมัติ (HR)" || !supLabel) hr = "⏳ HR: รออนุมัติ";
  else hr = "▫️ HR: รอหลังหัวหน้าทีมอนุมัติ";
  return lead + "\n" + hr;
}

// ---- Reading only what's needed (instead of .get() on whole collections every run) ----
// Each approval-type collection (leaves, swapRequests, selfSwapRequests, otRequests) is read as:
//   (1) docs created in the last LOOKBACK_DAYS (date-field range query), processed as before; plus
//   (2) docs still pending, any age (status "in" query); plus
//   (3) docs we saw pending last time that are now neither recent nor pending (= their status just
//       changed, e.g. an old leave approved today) — fetched by id from system/telegramPendingWatch.
// Docs older than LOOKBACK_DAYS are only acted on when their status differs from what the watch list
// last recorded, so an old request is never re-notified after its dedup row (STALE_DAYS = 30) is
// pruned. LOOKBACK_DAYS < STALE_DAYS keeps every in-window doc's dedup rows alive. All queries are
// single-field, so no composite index is needed. The very first run (no watch doc yet) only records
// what's pending, without sending anything for old docs (the old code already notified those).
var LOOKBACK_DAYS = 25;
function daysAgoISO(days){
  var d = new Date(nowThai().getTime() - days * 24 * 60 * 60 * 1000);
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
}
var pendingWatch = null; // { data: {collectionName: {docId: status}}, staged: {}, dirty: bool }
async function loadPendingWatch(){
  var doc = await db.collection("system").doc("telegramPendingWatch").get();
  pendingWatch = { data: doc.exists ? (doc.data() || {}) : {}, staged: {}, dirty: false };
}
function commitPendingWatch(name){
  if(!pendingWatch || !pendingWatch.staged[name]) return;
  pendingWatch.data[name] = pendingWatch.staged[name];
  delete pendingWatch.staged[name];
  pendingWatch.dirty = true;
}
async function savePendingWatch(){
  if(!pendingWatch || !pendingWatch.dirty) return;
  await db.collection("system").doc("telegramPendingWatch").set(pendingWatch.data);
}
function sameMap(a, b){
  var ka = Object.keys(a), kb = Object.keys(b);
  if(ka.length !== kb.length) return false;
  for(var i = 0; i < ka.length; i++) if(a[ka[i]] !== b[ka[i]]) return false;
  return true;
}
// Returns a snapshot-like object ({forEach, size}) of the docs that need processing.
async function fetchRelevant(name, dateField, since, pendingStatuses){
  var watch = pendingWatch ? (pendingWatch.data[name] || {}) : null;
  var queries = [db.collection(name).where(dateField, ">=", since).get()];
  if(pendingStatuses) queries.push(db.collection(name).where("status", "in", pendingStatuses).get());
  var res = await Promise.all(queries);
  var byId = {}, recent = {};
  res[0].forEach(function(d){ byId[d.id] = d; recent[d.id] = true; });
  if(res[1]) res[1].forEach(function(d){ byId[d.id] = d; });
  if(watch){
    var missing = Object.keys(watch).filter(function(id){ return !byId[id]; });
    if(missing.length){
      var docs = await db.getAll.apply(db, missing.map(function(id){ return db.collection(name).doc(id); }));
      docs.forEach(function(d){ if(d.exists) byId[d.id] = d; });
    }
  }
  var out = [], newWatch = {};
  Object.keys(byId).forEach(function(id){
    var d = byId[id], st = d.data().status;
    if(pendingStatuses && pendingStatuses.indexOf(st) !== -1) newWatch[id] = st;
    if(recent[id]){ out.push(d); return; }
    if(watch && watch[id] !== undefined && watch[id] !== st) out.push(d);
  });
  // staged, not saved yet — main() commits it only after this collection's notifications succeeded,
  // so a crash mid-send can't make us "forget" an old doc's status change.
  if(pendingStatuses && pendingWatch && !sameMap(newWatch, watch)) pendingWatch.staged[name] = newWatch;
  return { size: out.length, forEach: function(f){ out.forEach(f); } };
}
var PENDING_2STAGE = ["รออนุมัติ (หัวหน้าทีม)", "รออนุมัติ (HR)"];
var PENDING_SWAP = ["รอเพื่อนยืนยัน", "รออนุมัติ"];

// Separate from processReminders() above — does not touch or depend on the check-in/out shift reminders at all.
// Notifies whoever is the current required approver (same chain as the app's canApprove()/requiredApproverUidFor()):
// the requester's own supervisor while a leave is at "รออนุมัติ (หัวหน้าทีม)" (or every connected HR/admin/ceo if
// the requester has no supervisor), then every connected HR/admin/ceo once it reaches "รออนุมัติ (HR)".
// Also notifies the REQUESTER once the leave reaches a final result ("อนุมัติแล้ว" or "ไม่อนุมัติ").
// Everyone in CC_UIDS additionally gets a CC copy of every stage so they can follow the whole chain
// without having to be the direct approver at each step — requested after a routing mix-up where they
// only saw the later-stage message and assumed it was the first/only one.
async function processLeaveNotifications(empSnap){
  var results = await Promise.all([
    fetchRelevant("leaves", "requestedAt", daysAgoISO(LOOKBACK_DAYS), PENDING_2STAGE),
    db.collection("telegramLeaveNotified").get()
  ]);
  var leaveSnap = results[0], notifiedSnap = results[1];

  var empById = {};
  var hrTargets = [];
  empSnap.forEach(function(doc){
    var e = Object.assign({ id: doc.id }, doc.data());
    empById[e.id] = e;
    if(HR_ROLES[e.role] && e.telegramChatId) hrTargets.push(e);
  });

  var notified = {};
  notifiedSnap.forEach(function(doc){
    var n = doc.data();
    notified[n.leaveId + "_" + n.status + "_" + n.targetEmpId] = true;
  });

  var jobs = [];

  function sendAndMark(lv, chatId, targetEmpId, text){
    var key = lv.id + "_" + lv.status + "_" + targetEmpId;
    if(notified[key]) return;
    notified[key] = true; // guard against sending twice within the same run
    jobs.push(
      tgCall("sendMessage", { chat_id: chatId, text: text }).then(function(){
        return db.collection("telegramLeaveNotified").add({ leaveId: lv.id, status: lv.status, targetEmpId: targetEmpId, sentAt: new Date().toISOString() });
      })
    );
  }

  // excludeIds lists who NOT to CC — normally just the person(s) who already got the direct message
  // in this same event, never "skip the whole CC list because someone in it happened to be the direct
  // recipient" (that was the bug: when the direct target was itself a CC_UIDS member, e.g. a
  // supervisor who is also a CEO, the old code skipped CC'ing entirely, so the OTHER CC_UIDS members —
  // including the owner, even on their OWN leave request — never heard about it at all).
  function ccOwner(lv, text, excludeIds){
    excludeIds = excludeIds || [];
    CC_UIDS.forEach(function(uid){
      if(excludeIds.indexOf(uid) !== -1) return;
      var cc = empById[uid];
      if(!cc || !cc.telegramChatId) return;
      sendAndMark(lv, cc.telegramChatId, "CC_" + uid, "👁 (สำเนาแจ้งเตือน)\n" + text);
    });
  }

  // stageText is addressed to the actual approver ("รอคุณอนุมัติ..."); ccStageText is the same stage
  // described in neutral/third-person form, since the owner's CC copy isn't necessarily the one who
  // needs to act (e.g. they aren't HR, just watching) — reusing stageText verbatim in the CC would
  // wrongly claim "you, as HR, need to approve this" even when the owner holds a different role.
  // excludeIds defaults to just [target.id]; callers notifying several direct targets at once (e.g.
  // every HR-role employee) pass the full set of those targets' ids so the one shared CC pass doesn't
  // re-notify any of them while still reaching the rest of CC_UIDS.
  function notifyTarget(lv, target, requesterName, stageText, ccStageText, excludeIds){
    var range = lv.start === lv.end ? lv.start : (lv.start + " – " + lv.end);
    var chain = approvalChainLines(lv.status, empById[lv.empId], empById);
    var text = "📋 " + requesterName + " ยื่น" + lv.type + " (" + range + ")\nเหตุผล: " + (lv.reason || "-") + "\n" + chain + "\n👉 " + stageText + " — เข้าแอป FaceClock HR เพื่ออนุมัติครับ";
    sendAndMark(lv, target.telegramChatId, target.id, text);
    var ccText = "📋 " + requesterName + " ยื่น" + lv.type + " (" + range + ")\nเหตุผล: " + (lv.reason || "-") + "\n" + chain + "\nสถานะ: " + ccStageText;
    ccOwner(lv, ccText, excludeIds || [target.id]);
  }

  // Notifies the REQUESTER once their leave reaches a final result (approved or rejected) — separate
  // from notifyTarget() above, which notifies the approver while a leave is still pending.
  function notifyRequesterResult(lv, requester){
    var range = lv.start === lv.end ? lv.start : (lv.start + " – " + lv.end);
    var text = lv.status === "อนุมัติแล้ว"
      ? ("✅ ใบลา" + lv.type + " (" + range + ") ของคุณได้รับการอนุมัติแล้วครับ")
      : ("❌ ใบลา" + lv.type + " (" + range + ") ของคุณไม่ได้รับการอนุมัติครับ");
    var chain = approvalChainLines(lv.status, requester, empById);
    text += "\n" + chain;
    if(requester.telegramChatId) sendAndMark(lv, requester.telegramChatId, requester.id, text);
    var requesterName = requester.nickname || requester.name;
    ccOwner(lv, (lv.status === "อนุมัติแล้ว" ? "✅ " : "❌ ") + requesterName + " — ใบลา" + lv.type + " (" + range + ") " + (lv.status === "อนุมัติแล้ว" ? "ได้รับการอนุมัติแล้ว" : "ไม่ได้รับการอนุมัติ") + "\n" + chain, [requester.id]);
  }

  leaveSnap.forEach(function(doc){
    var lv = Object.assign({ id: doc.id }, doc.data());
    var requester = empById[lv.empId];
    if(!requester) return;

    if(lv.status === "อนุมัติแล้ว" || lv.status === "ไม่อนุมัติ"){
      notifyRequesterResult(lv, requester);
      return;
    }
    if(lv.status !== "รออนุมัติ (หัวหน้าทีม)" && lv.status !== "รออนุมัติ (HR)") return;
    var requesterName = requester.nickname || requester.name;

    if(lv.status === "รออนุมัติ (HR)"){
      var hrIds = hrTargets.map(function(t){ return t.id; });
      hrTargets.forEach(function(t){ notifyTarget(lv, t, requesterName, "รอ HR อนุมัติ", "รอ HR อนุมัติ", hrIds); });
      return;
    }
    // รออนุมัติ (หัวหน้าทีม)
    if(requester.supervisorId){
      var supervisor = empById[requester.supervisorId];
      if(supervisor && supervisor.telegramChatId) notifyTarget(lv, supervisor, requesterName, "รอคุณอนุมัติในฐานะหัวหน้าทีม", "รอหัวหน้าทีมอนุมัติ");
    } else {
      // no supervisor assigned — this employee reports straight to HR, so the recipient here is acting as HR, not as "their supervisor"
      var hrIds2 = hrTargets.map(function(t){ return t.id; });
      hrTargets.forEach(function(t){ notifyTarget(lv, t, requesterName, "ไม่มีหัวหน้าทีม รอคุณอนุมัติในฐานะ HR", "ไม่มีหัวหน้าทีม รอ HR อนุมัติ", hrIds2); });
    }
  });

  await Promise.all(jobs);
}

// Notifies the coworker-swap chain (same stages as the app's canApproveSwap()):
// the target coworker while "รอเพื่อนยืนยัน", then whoever approves (the requester's+target's shared
// supervisor if both report to the same one, else every connected HR/admin/ceo) while "รออนุมัติ",
// then the requester (and, once actually approved, the target too — their shift changes as well)
// once the request reaches a final result. Owner gets a CC of every stage, same as leave notifications.
async function processSwapNotifications(empSnap){
  var results = await Promise.all([
    fetchRelevant("swapRequests", "createdAt", daysAgoISO(LOOKBACK_DAYS), PENDING_SWAP),
    db.collection("telegramSwapNotified").get()
  ]);
  var swapSnap = results[0], notifiedSnap = results[1];

  var empById = {};
  var hrTargets = [];
  empSnap.forEach(function(doc){
    var e = Object.assign({ id: doc.id }, doc.data());
    empById[e.id] = e;
    if(HR_ROLES[e.role] && e.telegramChatId) hrTargets.push(e);
  });

  var notified = {};
  notifiedSnap.forEach(function(doc){
    var n = doc.data();
    notified[n.swapId + "_" + n.status + "_" + n.targetEmpId] = true;
  });

  var jobs = [];

  function sendAndMark(s, chatId, targetEmpId, text){
    var key = s.id + "_" + s.status + "_" + targetEmpId;
    if(notified[key]) return;
    notified[key] = true;
    jobs.push(
      tgCall("sendMessage", { chat_id: chatId, text: text }).then(function(){
        return db.collection("telegramSwapNotified").add({ swapId: s.id, status: s.status, targetEmpId: targetEmpId, sentAt: new Date().toISOString() });
      })
    );
  }

  // excludeIds: who NOT to CC — see the equivalent comment on ccOwner() in processLeaveNotifications()
  // for why this can never be "skip the whole CC pass because the direct target is a CC_UIDS member".
  function ccOwner(s, text, excludeIds){
    excludeIds = excludeIds || [];
    CC_UIDS.forEach(function(uid){
      if(excludeIds.indexOf(uid) !== -1) return;
      var cc = empById[uid];
      if(!cc || !cc.telegramChatId) return;
      sendAndMark(s, cc.telegramChatId, "CC_" + uid, "👁 (สำเนาแจ้งเตือน)\n" + text);
    });
  }

  // ccText defaults to text, but any message addressed to the target as "คุณ" ("กับคุณ", "ของคุณ")
  // needs a neutral third-person version instead, since the owner's CC copy may not be that target —
  // see the equivalent comment in processLeaveNotifications() for why.
  function notifyOne(s, target, text, ccText, excludeIds){
    if(target.telegramChatId) sendAndMark(s, target.telegramChatId, target.id, text);
    ccOwner(s, ccText || text, excludeIds || [target.id]);
  }

  swapSnap.forEach(function(doc){
    var s = Object.assign({ id: doc.id }, doc.data());
    var req = empById[s.requesterId], tgt = empById[s.targetId];
    if(!req || !tgt) return;
    var reqName = req.nickname || req.name, tgtName = tgt.nickname || tgt.name;
    var range = "หยุด " + s.myDate + " / ทำงานแทน " + s.theirDate;

    if(s.status === "อนุมัติแล้ว" || s.status === "ไม่อนุมัติ"){
      var resultText = s.status === "อนุมัติแล้ว"
        ? ("✅ คำขอสลับวันหยุดระหว่าง " + reqName + " กับ " + tgtName + " (" + range + ") ได้รับการอนุมัติแล้วครับ")
        : ("❌ คำขอสลับวันหยุดระหว่าง " + reqName + " กับ " + tgtName + " (" + range + ") ไม่ได้รับการอนุมัติครับ");
      if(req.telegramChatId) sendAndMark(s, req.telegramChatId, req.id, resultText);
      if(tgt.telegramChatId) sendAndMark(s, tgt.telegramChatId, tgt.id, resultText);
      ccOwner(s, resultText, [req.id, tgt.id]);
      return;
    }
    if(s.status === "ปฏิเสธโดยเพื่อนร่วมงาน"){
      notifyOne(s, req, "❌ " + tgtName + " ปฏิเสธคำขอสลับวันหยุดของคุณ (" + range + ") ครับ",
        "❌ " + tgtName + " ปฏิเสธคำขอสลับวันหยุดของ " + reqName + " (" + range + ") ครับ");
      return;
    }
    if(s.status === "รอเพื่อนยืนยัน"){
      notifyOne(s, tgt, "🔁 " + reqName + " ขอสลับวันหยุดกับคุณ (" + range + ") — เข้าแอป FaceClock HR เพื่อยืนยันครับ",
        "🔁 " + reqName + " ขอสลับวันหยุดกับ " + tgtName + " (" + range + ") — รอ " + tgtName + " ยืนยัน");
      return;
    }
    if(s.status === "รออนุมัติ"){
      var text = "🔁 " + reqName + " ↔ " + tgtName + " ขอสลับวันหยุด (" + range + ") เพื่อนยืนยันแล้ว รออนุมัติ — เข้าแอป FaceClock HR เพื่ออนุมัติครับ";
      var sharedSupervisor = req.supervisorId && tgt.supervisorId && req.supervisorId === tgt.supervisorId ? empById[req.supervisorId] : null;
      if(sharedSupervisor){
        notifyOne(s, sharedSupervisor, text);
      } else {
        var hrIds = hrTargets.map(function(t){ return t.id; });
        hrTargets.forEach(function(t){ notifyOne(s, t, text, null, hrIds); });
      }
    }
  });

  await Promise.all(jobs);
}

// Notifies the self-swap chain — identical two-stage approval chain to leaves (requester's supervisor,
// then HR, once the request reaches a final result the requester is notified). Owner gets a CC of
// every stage, same as leave notifications.
async function processSelfSwapNotifications(empSnap){
  var results = await Promise.all([
    fetchRelevant("selfSwapRequests", "createdAt", daysAgoISO(LOOKBACK_DAYS), PENDING_2STAGE),
    db.collection("telegramSelfSwapNotified").get()
  ]);
  var reqSnap = results[0], notifiedSnap = results[1];

  var empById = {};
  var hrTargets = [];
  empSnap.forEach(function(doc){
    var e = Object.assign({ id: doc.id }, doc.data());
    empById[e.id] = e;
    if(HR_ROLES[e.role] && e.telegramChatId) hrTargets.push(e);
  });

  var notified = {};
  notifiedSnap.forEach(function(doc){
    var n = doc.data();
    notified[n.reqId + "_" + n.status + "_" + n.targetEmpId] = true;
  });

  var jobs = [];

  function sendAndMark(r, chatId, targetEmpId, text){
    var key = r.id + "_" + r.status + "_" + targetEmpId;
    if(notified[key]) return;
    notified[key] = true;
    jobs.push(
      tgCall("sendMessage", { chat_id: chatId, text: text }).then(function(){
        return db.collection("telegramSelfSwapNotified").add({ reqId: r.id, status: r.status, targetEmpId: targetEmpId, sentAt: new Date().toISOString() });
      })
    );
  }

  // excludeIds: who NOT to CC — see the equivalent comment on ccOwner() in processLeaveNotifications()
  // for why this can never be "skip the whole CC pass because the direct target is a CC_UIDS member".
  function ccOwner(r, text, excludeIds){
    excludeIds = excludeIds || [];
    CC_UIDS.forEach(function(uid){
      if(excludeIds.indexOf(uid) !== -1) return;
      var cc = empById[uid];
      if(!cc || !cc.telegramChatId) return;
      sendAndMark(r, cc.telegramChatId, "CC_" + uid, "👁 (สำเนาแจ้งเตือน)\n" + text);
    });
  }

  // ccStageText is the neutral/third-person version of stageText — see the comment on the equivalent
  // function in processLeaveNotifications() for why the CC copy can't just reuse the "รอคุณอนุมัติ..." text.
  function notifyTarget(r, target, requesterName, stageText, ccStageText, excludeIds){
    var range = "หยุด " + r.myDate + " / ทำงานแทน " + r.theirDate;
    var chain = approvalChainLines(r.status, empById[r.empId], empById);
    var text = "🔁 " + requesterName + " ขอเปลี่ยนวันหยุดของตัวเอง (" + range + ")\nเหตุผล: " + (r.reason || "-") + "\n" + chain + "\n👉 " + stageText + " — เข้าแอป FaceClock HR เพื่ออนุมัติครับ";
    if(target.telegramChatId) sendAndMark(r, target.telegramChatId, target.id, text);
    var ccText = "🔁 " + requesterName + " ขอเปลี่ยนวันหยุดของตัวเอง (" + range + ")\nเหตุผล: " + (r.reason || "-") + "\n" + chain + "\nสถานะ: " + ccStageText;
    ccOwner(r, ccText, excludeIds || [target.id]);
  }

  function notifyRequesterResult(r, requester){
    var range = "หยุด " + r.myDate + " / ทำงานแทน " + r.theirDate;
    var text = r.status === "อนุมัติแล้ว"
      ? ("✅ คำขอเปลี่ยนวันหยุดของคุณ (" + range + ") ได้รับการอนุมัติแล้วครับ")
      : ("❌ คำขอเปลี่ยนวันหยุดของคุณ (" + range + ") ไม่ได้รับการอนุมัติครับ");
    var chain = approvalChainLines(r.status, requester, empById);
    text += "\n" + chain;
    if(requester.telegramChatId) sendAndMark(r, requester.telegramChatId, requester.id, text);
    var requesterName = requester.nickname || requester.name;
    ccOwner(r, (r.status === "อนุมัติแล้ว" ? "✅ " : "❌ ") + requesterName + " — คำขอเปลี่ยนวันหยุด (" + range + ") " + (r.status === "อนุมัติแล้ว" ? "ได้รับการอนุมัติแล้ว" : "ไม่ได้รับการอนุมัติ") + "\n" + chain, [requester.id]);
  }

  reqSnap.forEach(function(doc){
    var r = Object.assign({ id: doc.id }, doc.data());
    var requester = empById[r.empId];
    if(!requester) return;

    if(r.status === "อนุมัติแล้ว" || r.status === "ไม่อนุมัติ"){
      notifyRequesterResult(r, requester);
      return;
    }
    if(r.status !== "รออนุมัติ (หัวหน้าทีม)" && r.status !== "รออนุมัติ (HR)") return;
    var requesterName = requester.nickname || requester.name;

    if(r.status === "รออนุมัติ (HR)"){
      var hrIds = hrTargets.map(function(t){ return t.id; });
      hrTargets.forEach(function(t){ notifyTarget(r, t, requesterName, "รอ HR อนุมัติ", "รอ HR อนุมัติ", hrIds); });
      return;
    }
    if(requester.supervisorId){
      var supervisor = empById[requester.supervisorId];
      if(supervisor && supervisor.telegramChatId) notifyTarget(r, supervisor, requesterName, "รอคุณอนุมัติในฐานะหัวหน้าทีม", "รอหัวหน้าทีมอนุมัติ");
    } else {
      var hrIds2 = hrTargets.map(function(t){ return t.id; });
      hrTargets.forEach(function(t){ notifyTarget(r, t, requesterName, "ไม่มีหัวหน้าทีม รอคุณอนุมัติในฐานะ HR", "ไม่มีหัวหน้าทีม รอ HR อนุมัติ", hrIds2); });
    }
  });

  await Promise.all(jobs);
}

// OT requests (otRequests) — same two-stage approval chain and same message routing as leaves:
// the requester's supervisor while "รออนุมัติ (หัวหน้าทีม)" (every connected HR/admin/ceo if the
// requester has no supervisor), then every connected HR/admin/ceo at "รออนุมัติ (HR)", then the
// requester once it reaches "อนุมัติแล้ว"/"ไม่อนุมัติ". CC_UIDS get a copy of every stage.
// Only requests made on/after OT_NOTIFY_START (the day this was switched on) are considered, so the
// first run doesn't flood everyone with every OT request ever made — and only the last
// OT_LOOKBACK_DAYS of those, so a request is never re-notified after its dedup row is pruned
// (STALE_DAYS = 30). requestedAt is a "YYYY-MM-DD" string, so a single-field range query works
// without a composite index and keeps this cheap on the daily read quota.
var OT_NOTIFY_START = "2026-12-03";
var OT_LOOKBACK_DAYS = 25;
async function processOtNotifications(empSnap){
  var lookback = new Date(nowThai().getTime() - OT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  var lookbackISO = lookback.getUTCFullYear() + "-" + pad2(lookback.getUTCMonth() + 1) + "-" + pad2(lookback.getUTCDate());
  var since = lookbackISO > OT_NOTIFY_START ? lookbackISO : OT_NOTIFY_START;
  var results = await Promise.all([
    fetchRelevant("otRequests", "requestedAt", since, PENDING_2STAGE),
    db.collection("telegramOtNotified").get()
  ]);
  var otSnap = results[0], notifiedSnap = results[1];

  var empById = {};
  var hrTargets = [];
  empSnap.forEach(function(doc){
    var e = Object.assign({ id: doc.id }, doc.data());
    empById[e.id] = e;
    if(HR_ROLES[e.role] && e.telegramChatId) hrTargets.push(e);
  });

  var notified = {};
  notifiedSnap.forEach(function(doc){
    var n = doc.data();
    notified[n.otId + "_" + n.status + "_" + n.targetEmpId] = true;
  });

  var jobs = [];

  function sendAndMark(ot, chatId, targetEmpId, text){
    var key = ot.id + "_" + ot.status + "_" + targetEmpId;
    if(notified[key]) return;
    notified[key] = true; // guard against sending twice within the same run
    jobs.push(
      tgCall("sendMessage", { chat_id: chatId, text: text }).then(function(){
        return db.collection("telegramOtNotified").add({ otId: ot.id, status: ot.status, targetEmpId: targetEmpId, sentAt: new Date().toISOString() });
      })
    );
  }

  // Same excludeIds behaviour as ccOwner() in processLeaveNotifications().
  function ccOwner(ot, text, excludeIds){
    excludeIds = excludeIds || [];
    CC_UIDS.forEach(function(uid){
      if(excludeIds.indexOf(uid) !== -1) return;
      var cc = empById[uid];
      if(!cc || !cc.telegramChatId) return;
      sendAndMark(ot, cc.telegramChatId, "CC_" + uid, "👁 (สำเนาแจ้งเตือน)\n" + text);
    });
  }

  function otDesc(ot){
    return "OT วันที่ " + ot.date + " เวลา " + ot.start + "–" + ot.end + " น. (คิด " + ot.hours + " ชม." + (ot.dayType === "holiday" ? " · วันหยุด" : "") + ")";
  }

  function notifyTarget(ot, target, requesterName, stageText, ccStageText, excludeIds){
    var head = "⏱️ " + requesterName + " ขอทำ " + otDesc(ot) + "\nเหตุผล: " + (ot.reason || "-") + "\n" + approvalChainLines(ot.status, empById[ot.empId], empById);
    sendAndMark(ot, target.telegramChatId, target.id, head + "\n👉 " + stageText + " — เข้าแอป HR Betafit แท็บ OT เพื่ออนุมัติครับ");
    ccOwner(ot, head + "\nสถานะ: " + ccStageText, excludeIds || [target.id]);
  }

  function notifyRequesterResult(ot, requester){
    var ok = ot.status === "อนุมัติแล้ว";
    var text = ok
      ? ("✅ คำขอ " + otDesc(ot) + " ของคุณได้รับการอนุมัติแล้วครับ")
      : ("❌ คำขอ " + otDesc(ot) + " ของคุณไม่ได้รับการอนุมัติครับ");
    var chain = approvalChainLines(ot.status, requester, empById);
    text += "\n" + chain;
    if(requester.telegramChatId) sendAndMark(ot, requester.telegramChatId, requester.id, text);
    var requesterName = requester.nickname || requester.name;
    ccOwner(ot, (ok ? "✅ " : "❌ ") + requesterName + " — คำขอ " + otDesc(ot) + " " + (ok ? "ได้รับการอนุมัติแล้ว" : "ไม่ได้รับการอนุมัติ") + "\n" + chain, [requester.id]);
  }

  otSnap.forEach(function(doc){
    var ot = Object.assign({ id: doc.id }, doc.data());
    var requester = empById[ot.empId];
    if(!requester) return;

    if(ot.status === "อนุมัติแล้ว" || ot.status === "ไม่อนุมัติ"){
      notifyRequesterResult(ot, requester);
      return;
    }
    if(ot.status !== "รออนุมัติ (หัวหน้าทีม)" && ot.status !== "รออนุมัติ (HR)") return;
    var requesterName = requester.nickname || requester.name;

    if(ot.status === "รออนุมัติ (HR)"){
      var hrIds = hrTargets.map(function(t){ return t.id; });
      hrTargets.forEach(function(t){ notifyTarget(ot, t, requesterName, "รอ HR อนุมัติ", "รอ HR อนุมัติ", hrIds); });
      return;
    }
    // รออนุมัติ (หัวหน้าทีม)
    if(requester.supervisorId){
      var supervisor = empById[requester.supervisorId];
      if(supervisor && supervisor.telegramChatId) notifyTarget(ot, supervisor, requesterName, "รอคุณอนุมัติในฐานะหัวหน้าทีม", "รอหัวหน้าทีมอนุมัติ");
      else ccOwner(ot, "⏱️ " + requesterName + " ขอทำ " + otDesc(ot) + "\nเหตุผล: " + (ot.reason || "-") + "\n" + approvalChainLines(ot.status, requester, empById) + "\nสถานะ: รอหัวหน้าทีมอนุมัติ");
    } else {
      var hrIds2 = hrTargets.map(function(t){ return t.id; });
      hrTargets.forEach(function(t){ notifyTarget(ot, t, requesterName, "ไม่มีหัวหน้าทีม รอคุณอนุมัติในฐานะ HR", "ไม่มีหัวหน้าทีม รอ HR อนุมัติ", hrIds2); });
    }
  });

  await Promise.all(jobs);
}

// "ส่งให้ HR ตรวจ" button in the web app's ตารางเข้างาน tab (added 2026-12-09): a live team lead
// creates one shiftReviewPings doc with notifiedAt:null. We tell HR (role hr/admin with Telegram)
// ONCE per ping, no repeat reminders. Cheap: the query normally matches 0 docs (= 1 read per run).
// Each doc is claimed first (update with lastUpdateTime precondition) so overlapping runs can't
// both send it; several pings from the same lead in one run are merged into one message.
var SHIFT_PING_ROLES = { hr: 1, admin: 1 };
async function processShiftReviewPings(empSnap){
  var snap = await db.collection("shiftReviewPings").where("notifiedAt", "==", null).limit(50).get();
  if(snap.empty) return;

  var empById = {};
  var hrTargets = [];
  empSnap.forEach(function(doc){
    var e = Object.assign({ id: doc.id }, doc.data());
    empById[e.id] = e;
    if(SHIFT_PING_ROLES[e.role] && e.active !== false && e.telegramChatId) hrTargets.push(e);
  });

  var byLead = {};
  for(var i = 0; i < snap.docs.length; i++){
    var doc = snap.docs[i];
    try{
      await doc.ref.update({ notifiedAt: new Date().toISOString() }, { lastUpdateTime: doc.updateTime });
    }catch(e){
      if(e && e.code === 9) continue; // FAILED_PRECONDITION: another run already claimed it
      console.error("shift ping claim error", doc.id, e);
      continue;
    }
    var p = doc.data();
    var g = byLead[p.requestedBy] || (byLead[p.requestedBy] = { count: 0, dateFrom: p.dateFrom, dateTo: p.dateTo });
    g.count = Math.max(g.count, p.count || 0); // the latest press already counts every pending entry
    if(p.dateFrom < g.dateFrom) g.dateFrom = p.dateFrom;
    if(p.dateTo > g.dateTo) g.dateTo = p.dateTo;
  }

  function shortDate(iso){ var p = String(iso || "").split("-"); return p.length === 3 ? (+p[2]) + "/" + (+p[1]) : iso; }

  var jobs = [];
  Object.keys(byLead).forEach(function(uid){
    var g = byLead[uid];
    var lead = empById[uid];
    var name = lead ? (lead.nickname || lead.name) : "หัวหน้าทีมไลฟ์";
    var range = g.dateFrom === g.dateTo ? shortDate(g.dateFrom) : shortDate(g.dateFrom) + " – " + shortDate(g.dateTo);
    var text = "🕘 " + name + " ลงเวลาเข้างานทีมไลฟ์เสร็จแล้ว " + g.count + " รายการ (วันที่ " + range + ")\n" +
      "รอ HR ตรวจ — เข้าแอป HR Betafit แท็บ \"ตารางเข้างาน\" เพื่อกดนำไปใช้ครับ";
    if(!hrTargets.length) console.error("shift ping: no HR with Telegram to notify");
    hrTargets.forEach(function(t){
      jobs.push(tgCall("sendMessage", { chat_id: t.telegramChatId, text: text }).catch(function(e){ console.error("shift ping send error", t.id, e); }));
    });
    console.log("shift ping sent for " + uid + ": " + g.count + " items to " + hrTargets.length + " HR");
  });
  await Promise.all(jobs);
}

// Separate from the functions above — notifies every connected, active employee once per new
// company announcement (dedup via telegramAnnouncementNotified, keyed by announcement+employee).
async function processAnnouncementNotifications(empSnap){
  var results = await Promise.all([
    fetchRelevant("announcements", "createdAt", Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000, null),
    db.collection("telegramAnnouncementNotified").get()
  ]);
  var annSnap = results[0], notifiedSnap = results[1];

  var targets = [];
  empSnap.forEach(function(doc){
    var e = Object.assign({ id: doc.id }, doc.data());
    if(e.active !== false && e.telegramChatId) targets.push(e);
  });

  var notified = {};
  notifiedSnap.forEach(function(doc){
    var n = doc.data();
    notified[n.annId + "_" + n.targetEmpId] = true;
  });

  var jobs = [];
  annSnap.forEach(function(doc){
    var ann = Object.assign({ id: doc.id }, doc.data());
    targets.forEach(function(t){
      var key = ann.id + "_" + t.id;
      if(notified[key]) return;
      notified[key] = true;
      var text = "📢 ประกาศใหม่: " + ann.title + "\n" + ann.body + "\n— " + ann.author;
      jobs.push(
        tgCall("sendMessage", { chat_id: t.telegramChatId, text: text }).then(function(){
          return db.collection("telegramAnnouncementNotified").add({ annId: ann.id, targetEmpId: t.id, sentAt: new Date().toISOString() });
        })
      );
    });
  });

  await Promise.all(jobs);
}

// Live slot not started on time: once a liveSlots round is LIVE_LATE_MIN past its schedStart and the
// host still hasn't pressed "เริ่มไลฟ์" (actualStart empty), tell the host + their team lead
// (supervisorId; every connected HR/admin/ceo instead if they have no supervisor). Once per round:
// a row in telegramLiveLateNotified (doc id = slotId_date_schedStart), so a rescheduled start time can
// alert again. NOT stored on the liveSlots doc itself: firestore.rules liveSlotKeysOk() uses
// keys().hasOnly([...]), so any extra field there makes HR/team-lead edits of that slot permission-denied.
// Slots that still carry the old lateAlertFor/lateAlertAt fields (written by the first version of this
// function on 2026-12-03) get those fields removed here, so they become editable again.
// Skipped: started slots, deleted (cancelled) slots, inactive hosts, hosts on an approved leave that
// day, and hosts whose day is off (same isDayOff() as the check-in reminders). Reads only today's
// slots (plus yesterday's during 00:00–00:59, for rounds that start just before midnight); leaves /
// overrides / holidays are read only when there's actually a late slot to check.
var LIVE_LATE_MIN = 10;
function lateDocId(slotId, key){ return slotId + "_" + String(key).replace(/[^0-9]/g, ""); }
function hhmmToMin(s){ var p = String(s || "").split(":"); return (+p[0]) * 60 + (+p[1] || 0); }
async function processLiveLate(empSnap){
  var today = todayISO(), nowMin = nowMinutes();
  var dates = [today];
  if(nowMin < 60) dates.push(daysAgoISO(1));
  var slotSnap = await db.collection("liveSlots").where("date", "in", dates).get();

  var empById = {}, hrTargets = [];
  empSnap.forEach(function(doc){
    var e = Object.assign({ id: doc.id }, doc.data());
    empById[e.id] = e;
    if(HR_ROLES[e.role] && e.telegramChatId && e.active !== false) hrTargets.push(e);
  });

  var late = [], cleanup = [];
  slotSnap.forEach(function(doc){
    var s = Object.assign({ id: doc.id }, doc.data());
    if(s.lateAlertFor !== undefined || s.lateAlertAt !== undefined){
      var legacyKey = s.lateAlertFor;
      cleanup.push(db.collection("liveSlots").doc(s.id).update({
        lateAlertFor: admin.firestore.FieldValue.delete(), lateAlertAt: admin.firestore.FieldValue.delete()
      }).then(function(){
        if(!legacyKey) return;
        return db.collection("telegramLiveLateNotified").doc(lateDocId(s.id, legacyKey)).set({ slotId: s.id, key: legacyKey, sentAt: s.lateAlertAt || new Date().toISOString() });
      }));
      if(legacyKey === s.date + " " + s.schedStart) return; // already alerted for this start time
    }
    if(s.actualStart || !s.schedStart || !s.schedEnd) return;
    var key = s.date + " " + s.schedStart;
    var start = hhmmToMin(s.schedStart) - (s.date === today ? 0 : 1440);
    var span = hhmmToMin(s.schedEnd) - hhmmToMin(s.schedStart);
    if(span <= 0) span += 1440;
    var elapsed = nowMin - start;
    if(elapsed < LIVE_LATE_MIN || elapsed >= span) return; // not late yet, or the round is already over
    var emp = empById[s.empId];
    if(!emp || emp.active === false) return;
    s._key = key; s._elapsed = elapsed;
    late.push(s);
  });
  await Promise.all(cleanup);
  if(!late.length) return;

  // already alerted? (one doc read per late slot — only runs when something is actually late)
  var sentDocs = await db.getAll.apply(db, late.map(function(s){ return db.collection("telegramLiveLateNotified").doc(lateDocId(s.id, s._key)); }));
  late = late.filter(function(s, i){ return !sentDocs[i].exists; });
  if(!late.length) return;

  var empIds = late.map(function(s){ return s.empId; }).filter(function(v, i, a){ return a.indexOf(v) === i; }).slice(0, 30);
  var extra = await Promise.all([
    db.collection("leaves").where("empId", "in", empIds).get(),
    db.collection("shiftOverrides").where("date", "in", dates).get(),
    db.collection("holidays").where("date", "in", dates).get()
  ]);
  var leaves = [];
  extra[0].forEach(function(doc){ var l = doc.data(); if(l.status === "อนุมัติแล้ว") leaves.push(l); });
  var overridesByKey = {};
  extra[1].forEach(function(doc){ var o = doc.data(); overridesByKey[o.empId + "_" + o.date] = o; });
  var holidaySet = {};
  extra[2].forEach(function(doc){ holidaySet[doc.data().date] = true; });

  var jobs = [];
  late.forEach(function(s){
    var emp = empById[s.empId];
    // ใบลาครึ่งวันไม่ข้ามการเตือนไลฟ์ (เตือนตามตารางไลฟ์ปกติ — ถ้าไม่ไลฟ์รอบนั้น หัวหน้าทีมลบรอบออก)
    var onLeave = leaves.some(function(l){ return l.empId === s.empId && !isHalfLeaveDoc(l) && l.start <= s.date && s.date <= (l.end || l.start); });
    if(onLeave || isDayOff(emp, s.date, overridesByKey, holidaySet)) return;

    var name = emp.nickname || emp.name;
    var round = "รอบ " + s.schedStart + "–" + s.schedEnd + " (" + (s.channels || []).join(" + ") + (s.shop ? " · " + s.shop : "") + ")";
    var sends = [], sentTo = {};
    function send(chatId, text){
      if(!chatId || sentTo[chatId]) return;
      sentTo[chatId] = true;
      sends.push(tgCall("sendMessage", { chat_id: chatId, text: text }));
    }
    send(emp.telegramChatId, "⏰ ยังไม่ได้กด \"เริ่มไลฟ์\"\n" + round + " เลยเวลาเริ่มมา " + s._elapsed + " นาทีแล้ว\nถ้าเริ่มไลฟ์แล้ว กด \"เริ่มไลฟ์\" ในแอป HR Betafit ด้วยนะครับ");
    var leadText = "⏰ " + name + " ยังไม่กด \"เริ่มไลฟ์\"\n" + round + " เลยเวลาเริ่มมา " + s._elapsed + " นาทีแล้ว";
    if(emp.supervisorId){
      var lead = empById[emp.supervisorId];
      if(lead) send(lead.telegramChatId, leadText);
    } else {
      hrTargets.forEach(function(t){ send(t.telegramChatId, leadText + "\n(ไม่มีหัวหน้าทีม จึงแจ้ง HR)"); });
    }
    jobs.push(Promise.all(sends).then(function(){
      return db.collection("telegramLiveLateNotified").doc(lateDocId(s.id, s._key)).set({ slotId: s.id, key: s._key, sentAt: new Date().toISOString() });
    }));
  });
  await Promise.all(jobs);
}

// Dedup collections (telegramXNotified, telegramReminders) are never written to more than once per
// key, but nothing ever deleted them — after weeks of running every ~1-2 minutes, they grew into the
// biggest share of this project's daily Firestore read quota, since every run used to .get() each one
// in full just to build an in-memory "already sent" lookup. Deleting entries older than STALE_DAYS
// keeps each one bounded to roughly a month of history, so the full-collection reads below stay cheap
// indefinitely instead of growing with the account's entire lifetime.
var STALE_DAYS = 30;
async function pruneStale(collectionName, dateField){
  var cutoff = new Date(Date.now() - STALE_DAYS * 24 * 60 * 60 * 1000).toISOString();
  var snap = await db.collection(collectionName).where(dateField, "<", cutoff).get();
  if(snap.empty) return;
  var batch = db.batch();
  snap.forEach(function(doc){ batch.delete(doc.ref); });
  await batch.commit();
}

// processLeaveNotifications/processSwapNotifications/processSelfSwapNotifications/
// processAnnouncementNotifications used to .get() their whole source collection (leaves,
// swapRequests, selfSwapRequests, announcements — none of these are pruned, unlike the
// dedup collections above; now narrowed by fetchRelevant()) plus their whole dedup collection, every single run. At a
// 5-minute cron interval that's 288 full reads of each/day and was enough by itself to hit
// the Firestore free-tier daily read quota ("Quota exceeded", gRPC code 8) on 2026-11-25.
// These four aren't time-critical the way check-in/out reminders are (a few minutes'
// delay on a leave-approval ping is fine), so they're gated to run only once every
// HEAVY_INTERVAL_MIN, cutting their share of the daily read count by the same factor —
// while processReminders() above keeps running every invocation at full frequency, since
// its queries are already date-filtered (cheap) and its 15-minute before/after window
// depends on the short cron interval to reliably catch each shift's deadline.
var HEAVY_INTERVAL_MIN = 15;
var heavyGateData = null; // system/telegramHeavyGate as read by shouldRunHeavy() this run — reused by processAbsences() so it costs no extra read
var NIGHT_PAUSE_START_MIN = 1 * 60;       // 01:00
var NIGHT_PAUSE_END_MIN = 5 * 60 + 30;    // 05:30
async function shouldRunHeavy(){
  var ref = db.collection("system").doc("telegramHeavyGate");
  var doc = await ref.get();
  heavyGateData = doc.exists ? doc.data() : {};
  var last = heavyGateData.lastRunAt || 0;
  if(Date.now() - last < HEAVY_INTERVAL_MIN * 60 * 1000) return false;
  await ref.set({ lastRunAt: Date.now() }, { merge: true });
  return true;
}

// ---- Auto "ขาดงาน" (absent) status ----
// The app shows/filters/counts an attendance status "ขาดงาน" (= workday, no scan at all, no approved leave),
// but nothing ever wrote it, so absent days just showed "ไม่มีข้อมูล". Once a day (first run at/after
// NIGHT_PAUSE_END_MIN, i.e. ~05:30 Thai) this writes it for each finished day since the last one done —
// "yesterday" is used, never today, so late/overnight shifts (scan-out allowed up to 6 h after shift end)
// are long over. Only creates a record when the employee has NO attendance doc for that date at all, so it
// never overwrites a scan or a leave. A leave approved later still works: setLeaveStatus() in the app
// updates the existing doc's status to the leave type. Progress is kept in system/telegramHeavyGate
// (absentDoneDate), which shouldRunHeavy() already reads every run — no extra read per run.
var ABSENT_START_DATE = "2026-12-08"; // never backfill before the day this feature was requested
var ABSENT_MAX_DAYS_PER_RUN = 7;      // catch-up cap if the bot was down for a while
function addDaysISO(dateISO, n){
  var p = dateISO.split("-");
  var d = new Date(Date.UTC(+p[0], +p[1]-1, +p[2] + n));
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
}
async function processAbsences(empSnap){
  if(!heavyGateData) return;                       // gate doc not read this run (error) — try next run
  if(nowMinutes() < NIGHT_PAUSE_END_MIN) return;   // 00:00–05:29: yesterday's overnight scan-outs may still come in
  var yesterday = addDaysISO(todayISO(), -1);
  var from = heavyGateData.absentDoneDate ? addDaysISO(heavyGateData.absentDoneDate, 1) : ABSENT_START_DATE;
  if(from < ABSENT_START_DATE) from = ABSENT_START_DATE;
  if(from > yesterday) return;                     // already done — the usual case, zero reads
  var dates = [];
  for(var d = from; d <= yesterday && dates.length < ABSENT_MAX_DAYS_PER_RUN; d = addDaysISO(d, 1)) dates.push(d);

  for(var i = 0; i < dates.length; i++){
    var date = dates[i];
    var res = await Promise.all([
      db.collection("attendance").where("date", "==", date).get(),
      db.collection("shiftOverrides").where("date", "==", date).get(),
      db.collection("holidays").where("date", "==", date).get(),
      db.collection("leaves").where("end", ">=", date).get()
    ]);
    var hasRec = {};
    res[0].forEach(function(doc){ hasRec[doc.data().empId] = true; });
    var overridesByKey = {};
    res[1].forEach(function(doc){ var o = doc.data(); overridesByKey[o.empId + "_" + o.date] = o; });
    var holidaySet = {};
    res[2].forEach(function(doc){ holidaySet[doc.data().date] = true; });
    var onLeave = {}, halfLeaveDay = {};
    res[3].forEach(function(doc){
      var l = doc.data();
      if(!(l.status === "อนุมัติแล้ว" && l.start <= date && date <= l.end)) return;
      if(isHalfLeaveDoc(l)) halfLeaveDay[l.empId] = l.half; // ลาครึ่งวันแต่ไม่มาเลย → ยังลงขาดงาน (แอปนับขาด 0.5 / ลา 0.5)
      else onLeave[l.empId] = true;
    });
    // start of that Thai day, as a real instant — someone added to the system during/after that day
    // (first day, onboarding) isn't counted absent for it
    var p = date.split("-");
    var dayStartMs = Date.UTC(+p[0], +p[1]-1, +p[2]) - THAI_OFFSET_MS;

    var toWrite = [];
    empSnap.forEach(function(doc){
      var emp = Object.assign({ id: doc.id }, doc.data());
      if(emp.active === false) return;
      if(emp.role === "ceo") return;                                   // CEOs don't scan
      if(doc.createTime && doc.createTime.toMillis() >= dayStartMs) return;
      if(emp.dailyOnly && !overridesByKey[emp.id + "_" + date]) return; // daily worker with no shift that day
      if(isDayOff(emp, date, overridesByKey, holidaySet)) return;
      if(onLeave[emp.id]) return;
      if(hasRec[emp.id]) return;                                       // any record (scan, leave, earlier run) — leave it alone
      var eff = effectiveShift(emp, overridesByKey, date);
      if(eff.winStart == null && eff.winEnd == null) return;           // no working hours set at all
      toWrite.push({
        empId: emp.id, date: date, checkIn: null, checkOut: null, status: "ขาดงาน",
        locId: null, note: halfLeaveDay[emp.id]
          ? "ระบบบันทึกอัตโนมัติ: มีใบลาครึ่งวัน (" + halfLeaveDay[emp.id] + ") แต่ไม่สแกนเข้างานอีกครึ่งวัน"
          : "ระบบบันทึกอัตโนมัติ: ไม่สแกนเข้างานและไม่มีใบลา",
        checkInPhoto: null, checkOutPhoto: null,
        autoAbsent: true
      });
    });
    // Fixed doc id + create() (fails with ALREADY_EXISTS, gRPC code 6, instead of overwriting): two runs can
    // overlap (cron-job.org/VPS dispatch + schedule, no workflow concurrency), and both may read the same
    // absentDoneDate — this way the second one just skips instead of adding a duplicate "ขาดงาน" doc.
    // One doc at a time (not one batch) so a single conflict doesn't fail everyone else's write.
    var n = 0, failed = false;
    await Promise.all(toWrite.map(function(rec){
      return db.collection("attendance").doc("absent_" + rec.empId + "_" + rec.date).create(rec)
        .then(function(){ n++; })
        .catch(function(e){
          if(e && e.code === 6) return; // already written by an overlapping run
          failed = true; console.error("absent write error", rec.empId, rec.date, e);
        });
    }));
    if(failed) return; // leave absentDoneDate as is — the next run retries this date (written ones skip via code 6 / hasRec)
    await db.collection("system").doc("telegramHeavyGate").set({ absentDoneDate: date }, { merge: true });
    heavyGateData.absentDoneDate = date;
    console.log("absent marked for " + date + ": " + n);
  }
}

// ผู้ช่วย HR (assistant.js): โหลดเฉพาะตอนใช้และครอบ try ไว้ทั้งหมด — พังยังไงก็ไม่กระทบการแจ้งเตือนเดิม
async function runAssistant(empSnap, withCheck){
  var ctx = { db: db, tgCall: tgCall, today: todayISO, nowMinutes: nowMinutes };
  if(withCheck){
    try{ await require("./assistant").dailyCheck(ctx, empSnap, CC_UIDS[0]); }catch(e){ console.error("daily check error", e && e.name, e && e.code); }
  }
  try{ await require("./assistant").answerAll(ctx, empSnap, assistantQuestions); }catch(e){ console.error("assistant error", e && e.name, e && e.code); }
}

(async function main(){
  try{
    await processRegistrations();
  }catch(e){ console.error("registration error", e); }

  // Night pause: nobody starts/ends a shift or goes live between 01:00 and 05:30 (Thai time), but every
  // 5-minute run still cost ~80 reads (~1K/hour, ~6K/night). Only registrations keep running (1 read).
  // Ends at 05:30, not 06:00, so a 06:00 shift's "before" reminder window (from 05:50) is still caught.
  var nm = nowMinutes();
  if(nm >= NIGHT_PAUSE_START_MIN && nm < NIGHT_PAUSE_END_MIN){
    console.log("night pause, skipping");
    if(assistantQuestions.length && process.env.ANTHROPIC_API_KEY){
      try{ await runAssistant(await db.collection("employees").get(), false); }catch(e){ console.error("assistant error", e && e.name, e && e.code); }
    }
    return;
  }

  // employees is read by every function below — fetched once here and passed in, instead of each
  // function re-reading the whole collection independently (was 5x the necessary reads every run).
  var empSnap;
  try{
    empSnap = await db.collection("employees").get();
  }catch(e){ console.error("employees fetch error", e); return; }

  try{
    await processReminders(empSnap);
  }catch(e){ console.error("reminder error", e); }

  var runHeavy = true;
  try{
    runHeavy = await shouldRunHeavy();
  }catch(e){ console.error("heavy gate error", e); }

  try{
    await processAbsences(empSnap);
  }catch(e){ console.error("absent marking error", e); }

  try{
    await processLiveLate(empSnap);
  }catch(e){ console.error("live late error", e); }

  try{
    await processShiftReviewPings(empSnap);
  }catch(e){ console.error("shift review ping error", e); }

  if(runHeavy){
    try{
      await Promise.all([
        pruneStale("telegramLeaveNotified", "sentAt"),
        pruneStale("telegramSwapNotified", "sentAt"),
        pruneStale("telegramSelfSwapNotified", "sentAt"),
        pruneStale("telegramAnnouncementNotified", "sentAt"),
        pruneStale("telegramOtNotified", "sentAt"),
        pruneStale("telegramLiveLateNotified", "sentAt"),
        pruneStale("telegramReminders", "sentAt"),
        pruneStale("shiftReviewPings", "notifiedAt") // only already-notified pings (null never matches "<")
      ]);
    }catch(e){ console.error("prune error", e); }
    try{
      await loadPendingWatch();
    }catch(e){ console.error("pending watch load error", e); pendingWatch = null; }
    try{
      await processLeaveNotifications(empSnap);
      commitPendingWatch("leaves");
    }catch(e){ console.error("leave notification error", e); }
    try{
      await processSwapNotifications(empSnap);
      commitPendingWatch("swapRequests");
    }catch(e){ console.error("swap notification error", e); }
    try{
      await processSelfSwapNotifications(empSnap);
      commitPendingWatch("selfSwapRequests");
    }catch(e){ console.error("self-swap notification error", e); }
    try{
      await processAnnouncementNotifications(empSnap);
    }catch(e){ console.error("announcement notification error", e); }
    try{
      await processOtNotifications(empSnap);
      commitPendingWatch("otRequests");
    }catch(e){ console.error("OT notification error", e); }
    try{
      await savePendingWatch();
    }catch(e){ console.error("pending watch save error", e); }
  }

  await runAssistant(empSnap, true);
})();
