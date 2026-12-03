// ups-api.js — допродажи через наш сервер вместо Firestore apsell (upsell-switch-1202, Олег-2, 02.12.2026).
// Отдаёт ТЕ ЖЕ функции, что Firestore SDK (getFirestore, collection, doc, query, where, orderBy, limit, onSnapshot,
// getDocs, addDoc, updateDoc, deleteDoc, setDoc, serverTimestamp), поэтому в страницах меняется только импорт:
//   import * as FSDK from ".../firebase-firestore.js";  import { upsellDb } from "./ups-api.js";
//   const { getFirestore, collection, ... } = upsellDb(FSDK);
// Источник: UPS_DEFAULT ниже — главный; ?source=server|firestore действует только в этой вкладке до закрытия (sessionStorage,
// ревью С10) — чтобы ссылка не переключила компьютер навсегда и откат UPS_DEFAULT работал на всех.
//  - чтение: окно дат/коллекция одним запросом, дальше опрос «изменения после rev» раз в UPS_POLL_MS (вместо onSnapshot);
//  - запись: сразу на сервер; сервер недоступен — в очередь localStorage "ups-queue-v1" (видна на странице), повтор раз в 15 с;
//    у новых записей id создаётся в браузере, поэтому правки записи из очереди не теряются;
//  - каждая запись — с версией (ревью С2). Запись уже изменили: для статуса — не затираем (перечитываем);
//    для правки полей/удаления/конфигов — перечитываем и повторяем один раз поверх свежей версии (как updateDoc Firestore);
//  - доступ — токен устройства (выдаёт владелец), хранится в localStorage "ups-token".
export const UPS_DEFAULT = "firestore";           // ← при переключении КЦ: "server"
export const UPS_API = "https://5-222-43-145.sslip.io/api/upsell";
const UPS_POLL_MS = 10000, QKEY = "ups-queue-v1", TKEY = "ups-token", SKEY = "ups-source";

export function upsSource() {
  try {
    try { localStorage.removeItem(SKEY); } catch (e) { /* старый постоянный выбор (до ревью С10) — убираем */ }
    const q = new URLSearchParams(location.search).get("source");
    if (q === "server" || q === "firestore") sessionStorage.setItem(SKEY, q);
    const s = sessionStorage.getItem(SKEY);
    return s === "server" || s === "firestore" ? s : UPS_DEFAULT;
  } catch (e) { return UPS_DEFAULT; }
}

export function upsellDb(FSDK) {
  if (upsSource() !== "server") return FSDK;
  return makeShim();
}

let shim = null;
function makeShim() {
  if (shim) return shim;
  const cache = {};            // col -> id -> {data, ver, deleted}
  const listeners = new Set(); // {ref, cb, err}
  let rev = 0, polling = null, started = false;
  const pad = (n) => String(n).padStart(2, "0");
  const isoOf = (s) => { const p = String(s || "").split("."); if (p.length !== 3) return ""; const d = new Date(+p[2], +p[1] - 1, +p[0]); return isNaN(d) ? "" : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const put = (d) => { (cache[d.col] ??= {})[d.id] = { data: d.data, ver: d.ver, deleted: !!d.deleted }; };
  const newId = () => { const a = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", b = crypto.getRandomValues(new Uint8Array(20)); return Array.from(b, (x) => a[x % 62]).join(""); };

  // ревью С11: один запрос токена на все одновременные запросы; отказ — не спрашиваем снова до перезагрузки
  let asked = false;
  function token() {
    let t = localStorage.getItem(TKEY) || "";
    if (!/^ups_[0-9a-f]{48}$/.test(t) && !asked) {
      asked = true;
      t = (prompt("Доступ до допродажів на сервері: введіть токен цього комп'ютера (видає власник)") || "").trim();
      if (/^ups_[0-9a-f]{48}$/.test(t)) { localStorage.setItem(TKEY, t); asked = false; }
    }
    return /^ups_[0-9a-f]{48}$/.test(t) ? t : "";
  }
  async function api(method, q, body) {
    const r = await fetch(UPS_API + (q || ""), { method, headers: { "X-Upsell-Token": token(), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && localStorage.getItem(TKEY)) { localStorage.removeItem(TKEY); asked = false; } // токен отозван — спросить заново один раз
    if (!r.ok) { const e = new Error(j.error || `HTTP ${r.status}`); e.status = r.status; e.code = r.status === 401 ? "permission-denied" : r.status === 409 ? "aborted" : "unavailable"; e.body = j; throw e; }
    return j;
  }
  // ── очередь записей ──
  const qRead = () => { try { return JSON.parse(localStorage.getItem(QKEY) || "[]"); } catch (e) { return []; } };
  const qWrite = (a) => { localStorage.setItem(QKEY, JSON.stringify(a)); showQueue(a.length); };
  function showQueue(n) {
    const el = document.getElementById("sync-status");
    if (!el) return;
    if (n) { el.className = "sync-status err"; el.textContent = `🟡 Не відправлено: ${n} (повтор кожні 15 с)`; }
    else if (/Не відправлено/.test(el.textContent)) { el.className = "sync-status ok"; el.textContent = "🟢 Синхронізовано"; }
  }
  async function send(op) {
    try { const j = await api("POST", "", op); if (j.doc) { put(j.doc); } return j; }
    catch (e) {
      if (e.status === 409 || e.status === 400 || e.status === 403) throw e;   // ответ сервера — не в очередь
      qWrite([...qRead(), op]); throw Object.assign(e, { queued: true });
    }
  }
  async function flush() {
    const a = qRead(); if (!a.length) return;
    const rest = [];
    for (let i = 0; i < a.length; i++) {
      try {
        const { _r, ...op } = a[i]; void _r;
        const j = await api("POST", "", op);
        // ревью 4 Б9: своя следующая правка той же записи в очереди (с той же старой версией) — на новую версию,
        // иначе она получит 409 и (для «только статуса») молча пропадёт; чужие правки (другая версия) не трогаем
        if (j.doc) { put(j.doc); for (let k = i + 1; k < a.length; k++) if (a[k].col === op.col && a[k].id === op.id && a[k].ver === op.ver) a[k] = { ...a[k], ver: j.doc.ver }; }
      }
      catch (e) {
        // ревью Б7: отложенный «только статус» при 409 НЕ повторяем — запись уже изменили (НП/другой компьютер), свежее не затираем
        const statusOnly = a[i].op === "update" && a[i].fields && Object.keys(a[i].fields).length === 1 && "status" in a[i].fields;
        if (e.status === 409 && statusOnly) { console.warn("ups queue: статус не записан — запись уже изменена", a[i].id); continue; }
        if (e.status === 409 && a[i].ver && !a[i]._r) { const cur = e.body && e.body.current; if (cur && !cur.deleted) { a[i] = { ...a[i], ver: cur.ver, _r: 1 }; i--; continue; } }
        if (e.status === 409 || e.status === 400 || e.status === 403) { console.warn("ups queue: отброшено", a[i], e.message); continue; }
        rest.push(...a.slice(i)); break;
      }
    }
    qWrite(rest); if (rest.length !== a.length) notifyAll();
  }
  // ── снимки как у Firestore ──
  async function sendVer(op, ref, statusOnly) {
    try { return await send(op); }
    catch (e) {
      if (e.status !== 409) throw e;
      await load({ type: "doc", col: ref.col, id: ref.id }).catch(() => {});
      if (statusOnly) { notifyAll(); return null; }
      const cur = cache[ref.col]?.[ref.id];
      if (op.op === "update" && (!cur || cur.deleted)) { notifyAll(); return null; }
      return await send({ ...op, ...(cur && cur.ver ? { ver: cur.ver } : {}) });
    }
  }
  function matches(ref, col, id, d) {
    if (ref.type === "doc") return ref.col === col && ref.id === id;
    if (ref.col !== col) return false;
    for (const w of ref.where || []) { const v = d.data[w[0]]; if (w[1] === "in" && !w[2].includes(v)) return false; if (w[1] === "==" && v !== w[2]) return false; }
    return true;
  }
  function snapFor(ref) {
    if (ref.type === "doc") {
      const d = cache[ref.col]?.[ref.id], ok = !!d && !d.deleted;
      return { id: ref.id, exists: () => ok, data: () => (ok ? structuredClone(d.data) : undefined) };
    }
    return null;
  }
  function snapList(ref, l) {
    let docs = Object.entries(cache[ref.col] || {}).filter(([id, d]) => !d.deleted && matches(ref, ref.col, id, d));
    if (ref.order) { const [f, dir] = ref.order; docs.sort((a, b) => String(a[1].data[f] ?? "").localeCompare(String(b[1].data[f] ?? "")) * (dir === "desc" ? -1 : 1)); }
    if (ref.limit) docs = docs.slice(0, ref.limit);
    const arr = docs.map(([id, d]) => ({ id, data: () => structuredClone(d.data), exists: () => true, _ver: d.ver }));
    // docChanges() как у Firestore: added / modified / removed относительно прошлого снимка этого слушателя
    const prev = (l && l.prev) || new Map(), now = new Map(arr.map((x) => [x.id, x._ver])), changes = [];
    for (const x of arr) { if (!prev.has(x.id)) changes.push({ type: "added", doc: x }); else if (prev.get(x.id) !== x._ver) changes.push({ type: "modified", doc: x }); }
    for (const id of prev.keys()) if (!now.has(id)) changes.push({ type: "removed", doc: { id, data: () => undefined, exists: () => false } });
    if (l) l.prev = now;
    return { docs: arr, size: arr.length, empty: !arr.length, forEach: (fn) => arr.forEach(fn), docChanges: () => changes };
  }
  const snapAny = (ref, l) => snapFor(ref) || snapList(ref, l);
  function notifyAll() { for (const l of listeners) { try { l.cb(snapAny(l.ref, l)); } catch (e) { console.error(e); } } }
  async function load(ref) {
    let j;
    if (ref.type === "doc") { j = await api("GET", `?col=${ref.col}&id=${encodeURIComponent(ref.id)}`).catch((e) => { if (e.status === 404) return { docs: [] }; throw e; }); if (j.doc) j.docs = [j.doc]; }
    else {
      const w = (ref.where || []).find((x) => x[0] === "date" && x[1] === "in");
      if (ref.col === "orders" && w) { const isos = w[2].map(isoOf).filter(Boolean).sort(); j = await api("GET", `?col=orders&from=${isos[0]}&to=${isos[isos.length - 1]}`); }
      else j = await api("GET", `?col=${ref.col}${ref.limit ? "&limit=" + Math.max(ref.limit, 500) : ""}`);
    }
    for (const d of j.docs || []) put(d);
    if (!rev && j.rev) rev = j.rev;
  }
  async function poll() {
    try {
      await flush();
      const j = await api("GET", `?since=${rev}`);
      for (const d of j.docs || []) put(d);
      rev = j.rev;
      if ((j.docs || []).length) notifyAll();
      if (j.more) setTimeout(poll, 50);
    } catch (e) { for (const l of listeners) l.err && l.err(e); }
  }
  function startPolling() { if (started) return; started = true; polling = setInterval(poll, UPS_POLL_MS); setInterval(flush, 15000); showQueue(qRead().length); }

  const ts = () => ({ ".sv": "timestamp" });
  const localTs = (data) => { const o = {}; for (const k in data) o[k] = data[k] && data[k][".sv"] === "timestamp" ? { seconds: Math.floor(Date.now() / 1000) } : data[k]; return o; };
  shim = {
    __server: true,
    __flush: () => flush(),        // для проверки и кнопки «відправити зараз»
    __queue: () => qRead().length,
    getFirestore: () => ({ server: true }),
    collection: (_db, col) => ({ type: "col", col }),
    doc: (_db, col, id) => { const c = typeof col === "object" ? col.col : col; return { type: "doc", col: c, id: id || newId(), parent: { id: c } }; },
    where: (f, op, v) => ({ where: [f, op, v] }),
    orderBy: (f, dir) => ({ order: [f, dir || "asc"] }),
    limit: (n) => ({ limit: n }),
    query: (ref, ...cs) => ({ ...ref, where: cs.filter((c) => c.where).map((c) => c.where), order: (cs.find((c) => c.order) || {}).order, limit: (cs.find((c) => c.limit) || {}).limit }),
    serverTimestamp: ts,
    onSnapshot(ref, cb, err) {
      const l = { ref, cb, err }; listeners.add(l);
      load(ref).then(() => { if (listeners.has(l)) cb(snapAny(ref, l)); startPolling(); }).catch((e) => err && err(e));
      return () => listeners.delete(l);
    },
    async getDocs(ref) { await load(ref); return snapAny(ref, null); },
    async getDoc(ref) { await load(ref); return snapAny(ref, null); },
    async addDoc(colRef, data) {
      const id = newId();
      put({ col: colRef.col, id, data: localTs(data), ver: 0 }); notifyAll();
      try { await send({ op: "create", col: colRef.col, id, data }); } catch (e) { if (!e.queued) { delete cache[colRef.col][id]; notifyAll(); throw e; } }
      notifyAll();
      return { id };
    },
    async updateDoc(ref, fields) {
      const cur = cache[ref.col]?.[ref.id];
      const onlyStatus = Object.keys(fields).length === 1 && "status" in fields;
      const op = { op: "update", col: ref.col, id: ref.id, fields, ...(cur && cur.ver ? { ver: cur.ver } : {}) };
      if (cur) { cur.data = { ...cur.data, ...localTs(fields) }; notifyAll(); }
      try { await sendVer(op, ref, onlyStatus); } catch (e) { if (!e.queued) throw e; }
      notifyAll();
    },
    async setDoc(ref, data) {
      const v = cache[ref.col]?.[ref.id]?.ver || 0;
      put({ col: ref.col, id: ref.id, data: localTs(data), ver: v }); notifyAll();
      try { await sendVer({ op: "set", col: ref.col, id: ref.id, data, ...(v ? { ver: v } : {}) }, ref, false); } catch (e) { if (!e.queued) throw e; }
      notifyAll();
    },
    async deleteDoc(ref) {
      const cur = cache[ref.col]?.[ref.id], v = cur?.ver || 0; if (cur) { cur.deleted = true; notifyAll(); }
      try { await sendVer({ op: "delete", col: ref.col, id: ref.id, ...(v ? { ver: v } : {}) }, ref, false); } catch (e) { if (!e.queued) throw e; }
    },
  };
  return shim;
}
