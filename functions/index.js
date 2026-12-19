// تفعيل «النسخة الكاملة» من لعبة الشفرة بكود يُشترى من Gumroad.
// الصفحة ترسل الكود، والدالة تتحقق منه عند Gumroad، ثم تكتب lic/{uid} لهذا الجهاز.
// قواعد Firestore لا تسمح بالمستويات الكاملة وإضافة الأسئلة إلا لمن له مستند lic.
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {defineString} = require("firebase-functions/params");
const {initializeApp} = require("firebase-admin/app");
const {getFirestore, FieldValue} = require("firebase-admin/firestore");
const crypto = require("crypto");

initializeApp();
const db = getFirestore();
const PRODUCT_ID = defineString("GUMROAD_PRODUCT_ID", {default: ""});
// الكود الواحد يعمل مدى الحياة على عدد محدود من الأجهزة (المتصفحات)
const MAX_DEVICES = 5;

exports.activate = onCall({region: "us-central1", maxInstances: 5}, async (req) => {
  const uid = req.auth && req.auth.uid;
  if (!uid) throw new HttpsError("unauthenticated", "sign-in required");
  const key = String((req.data && req.data.key) || "").trim().toUpperCase();
  if (!/^[A-Z0-9-]{8,64}$/.test(key)) throw new HttpsError("not-found", "invalid key");
  const pid = PRODUCT_ID.value();
  if (!pid) throw new HttpsError("failed-precondition", "GUMROAD_PRODUCT_ID is not set");

  const kid = crypto.createHash("sha256").update(key).digest("hex");
  const kref = db.doc("keys/" + kid);
  const lref = db.doc("lic/" + uid);
  const now = FieldValue.serverTimestamp();

  // الجهاز نفسه فعّل الكود من قبل: لا حاجة لسؤال Gumroad
  const snap = await kref.get();
  const known = snap.exists ? (snap.get("uids") || []) : [];
  if (known.includes(uid)) {
    await lref.set({k: kid, at: now});
    return {ok: true};
  }
  if (known.length >= MAX_DEVICES) throw new HttpsError("resource-exhausted", "device limit");

  let res, body = {};
  try {
    res = await fetch("https://api.gumroad.com/v2/licenses/verify", {
      method: "POST",
      headers: {"content-type": "application/x-www-form-urlencoded"},
      body: new URLSearchParams({product_id: pid, license_key: key, increment_uses_count: "false"}),
    });
    body = await res.json().catch(() => ({}));
  } catch (e) {
    throw new HttpsError("unavailable", "gumroad unreachable");
  }
  if (res.status === 404) throw new HttpsError("not-found", "invalid key");
  if (!res.ok || !body.success) throw new HttpsError("unavailable", "gumroad error " + res.status);
  const p = body.purchase || {};
  if (p.refunded || p.chargebacked || p.disputed) throw new HttpsError("permission-denied", "refunded");

  await db.runTransaction(async (t) => {
    const s = await t.get(kref);
    const uids = s.exists ? (s.get("uids") || []) : [];
    if (!uids.includes(uid)) {
      if (uids.length >= MAX_DEVICES) throw new HttpsError("resource-exhausted", "device limit");
      uids.push(uid);
    }
    t.set(kref, {uids, at: now, ...(s.exists ? {} : {first: now})}, {merge: true});
    t.set(lref, {k: kid, at: now});
  });
  return {ok: true};
});
