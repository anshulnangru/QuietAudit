"use strict";
/* Invoice assurance browser UI. Vanilla JS, no build step. All server text goes through textContent (documents are
   untrusted). Money strings are shown exactly as the API sends them. The UI holds no business rules: buttons come from
   the case's `actions`, and the server decides. */

const S = { csrf: sessionStorage.getItem("csrf"), me: null, workflows: null, notes: [], caseId: null };
const $ = (sel, root = document) => root.querySelector(sel);

// ---------- DOM helper ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k in el && typeof v !== "string") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  add(el, kids);
  return el;
}
function add(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.append(k instanceof Node ? k : String(k));
  }
  return el;
}
const clear = (el) => { el.replaceChildren(); return el; };
const human = (s) => String(s ?? "").replace(/[_.]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
const can = (perm) => !!S.me && S.me.permissions.includes(perm);

function fmtDate(v) {
  if (!v) return "";
  const d = new Date(v);
  if (isNaN(d)) return String(v);
  const thisYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(undefined, { year: thisYear ? undefined : "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
/* theme: follows the system setting until the person picks one with the theme button (remembered per browser) */
const DARK_Q = matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  const t = localStorage.getItem("theme") || (DARK_Q.matches ? "dark" : "light");
  document.documentElement.dataset.theme = t;
  document.getElementById("theme-btn")?.setAttribute("aria-label", t === "dark" ? "Switch to light theme" : "Switch to dark theme");
}
applyTheme();
DARK_Q.addEventListener("change", applyTheme);
document.getElementById("theme-btn")?.addEventListener("click", () => {
  localStorage.setItem("theme", document.documentElement.dataset.theme === "dark" ? "light" : "dark"); applyTheme();
});
function money(amount, currency) {
  if (amount == null || amount === "") return "";
  const n = Number(amount);
  if (!currency || !Number.isFinite(n)) return currency ? `${amount} ${currency}` : String(amount);
  try { return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(n); } // display only; stored values stay exact
  catch { return `${amount} ${currency}`; }
}
function val(v) {
  if (v == null || v === "") return h("span", { class: "muted", text: "none" });
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (Array.isArray(v)) {
    if (v.every((x) => x == null || typeof x !== "object")) return v.join(", ");
    if (v.every((x) => x && typeof x === "object" && !Array.isArray(x))) {
      const keys = [...new Set(v.flatMap(Object.keys))];
      return h("table", { class: "mini" }, h("thead", {}, h("tr", {}, keys.map((k) => h("th", { scope: "col", text: human(k) })))),
        h("tbody", {}, v.map((r) => h("tr", {}, keys.map((k) => h("td", {}, r[k] != null && typeof r[k] === "object" ? JSON.stringify(r[k]) : String(r[k] ?? "")))))));
    }
    return h("code", { text: JSON.stringify(v) });
  }
  if (typeof v === "object") return Object.entries(v).map(([k, x]) => `${human(k)}: ${x != null && typeof x === "object" ? JSON.stringify(x) : x ?? "none"}`).join("; ");
  if (typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(v)) return fmtDate(v);
  return String(v);
}

// ---------- toasts, dialogs ----------
function toast(msg, bad = false) {
  const t = h("div", { class: "toast" + (bad ? " bad" : ""), text: msg });
  $("#toasts").append(t);
  setTimeout(() => t.remove(), bad ? 9000 : 5000);
}
/* Modal form. fields: [{name,label,type:"text"|"textarea"|"select"|"password",options:[[v,l]],required,value,hint}]
   Resolves to an object of values, or null if cancelled. */
function ask(title, fields, { submit = "Confirm", intro } = {}) {
  const dlg = $("#dlg");
  return new Promise((resolve) => {
    const form = h("form", { method: "dialog" });
    const inputs = {};
    for (const f of fields) {
      const id = "dlg-" + f.name;
      let input;
      if (f.type === "textarea") input = h("textarea", { id, name: f.name, required: f.required, text: f.value || "" });
      else if (f.type === "select") {
        input = h("select", { id, name: f.name, required: f.required },
          f.options.map(([v, l, off]) => h("option", { value: v, text: l, selected: v === f.value, disabled: off })));
      } else input = h("input", { id, name: f.name, type: f.type || "text", required: f.required, value: f.value ?? "" });
      inputs[f.name] = input;
      add(form, [h("div", {}, h("label", { for: id, text: f.label + (f.required ? "" : " (optional)") }), input,
        f.hint ? h("div", { class: "small muted", text: f.hint }) : null)]);
    }
    const cancel = h("button", { class: "btn quiet", type: "button", text: "Cancel", onclick: () => { dlg.close(); } });
    add(form, [h("div", { class: "row" }, h("button", { class: "btn", type: "submit", text: submit }), cancel)]);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!form.reportValidity()) return;
      const out = {};
      for (const [k, el] of Object.entries(inputs)) out[k] = el.value.trim();
      done = true; dlg.close(); resolve(out);
    });
    let done = false;
    dlg.addEventListener("close", () => { if (!done) resolve(null); }, { once: true });
    add(clear(dlg), [h("h2", { id: "dlg-title", text: title }), intro ? h("p", { class: "muted", text: intro }) : null, form]);
    dlg.showModal();
    const first = form.querySelector("input,textarea,select");
    if (first) first.focus();
  });
}

// ---------- API ----------
class ApiError extends Error {
  constructor(status, body) {
    super((body && body.message) || `Request failed (${status}).`);
    this.status = status; this.code = body && body.code; this.requestId = body && body.request_id;
  }
}
async function api(path, { method = "GET", body, form } = {}) {
  const headers = {};
  const opts = { method, headers, credentials: "same-origin" };
  if (method !== "GET" && S.csrf) headers["X-CSRF-Token"] = S.csrf;
  if (form) opts.body = form;
  else if (body !== undefined) { headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  const r = await fetch(path, opts);
  const isJson = (r.headers.get("content-type") || "").includes("json");
  const data = isJson ? await r.json().catch(() => null) : null;
  if (r.status === 401 && path !== "/v1/session") { showSignIn(S.me ? "Your session ended. Sign in again." : ""); throw new ApiError(401, data); }
  if (!r.ok) throw new ApiError(r.status, data);
  return data;
}
async function apiBlob(path) {
  const r = await fetch(path, { credentials: "same-origin" });
  if (r.status === 401) { showSignIn(S.me ? "Your session ended. Sign in again." : ""); throw new ApiError(401, null); }
  if (!r.ok) throw new ApiError(r.status, await r.json().catch(() => null));
  return r.blob();
}
function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
async function download(path, name) {
  try { saveBlob(await apiBlob(path), name); } catch (e) { toast(e.message, true); }
}
// run an async UI action, show the error envelope's message
async function attempt(fn, okMsg) {
  try { const out = await fn(); if (okMsg) toast(okMsg); return out; }
  catch (e) { if (e.status !== 401) toast(e.message, true); return undefined; }
}

// ---------- sign in / shell ----------
function showSignIn(msg) {
  S.me = null;
  $("#app").hidden = true; aiOpen(false); $("#ai-fab").hidden = true;
  sessionStorage.removeItem("ai-conv"); AI.conv = null; AI.loaded = false; clear($("#ai-log"));
  $("#signin").hidden = false;
  $("#signin-err").textContent = msg || "";
  $("#demo-bar").hidden = true; sessionStorage.removeItem("demo");
  demoInfo().then((d) => { $("#demo-cta").hidden = $("#demo-or").hidden = !d.enabled; });
  $("#si-user").focus();
}
$("#signin-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  $("#signin-err").textContent = "";
  if (!f.reportValidity()) return;
  try {
    const out = await api("/v1/session", { method: "POST", body: { tenant: f.tenant.value, user: f.user.value.trim(), password: f.password.value } });
    S.csrf = out.csrf; sessionStorage.setItem("csrf", out.csrf);
    f.password.value = "";
    await boot();
  } catch (err) { $("#signin-err").textContent = err.message; }
});
$("#signout").addEventListener("click", async () => {
  await api("/v1/session", { method: "DELETE" }).catch(() => {});
  sessionStorage.removeItem("csrf"); S.csrf = null;
  showSignIn("Signed out.");
});

// ---------- icons (constant SVG paths, never server data) ----------
const ICONS = {
  home: '<path d="M4 11l8-6 8 6v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z"/>',
  inbox: '<path d="M4 13l2.5-7h11L20 13v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/><path d="M4 13h4l1.5 2h5L16 13h4"/>',
  audit: '<path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/><path d="M9 12l2 2 4-4"/>',
  pay: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18M7 15h3"/>',
  tasks: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5"/><path d="M5 20h14"/>',
  bell: '<path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  spark: '<path d="M12 4v4M12 16v4M4 12h4M16 12h4M7 7l2 2M15 15l2 2M17 7l-2 2M9 15l-2 2"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6 6 0 0 1 3.5 6"/>',
  chart: '<path d="M4 20V4M4 20h16"/><path d="M8 16v-5M12 16V8M16 16v-3"/>',
  flow: '<rect x="3" y="4" width="7" height="6" rx="1"/><rect x="14" y="14" width="7" height="6" rx="1"/><path d="M6.5 10v4a2 2 0 0 0 2 2H14"/>',
  plug: '<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0z"/><path d="M12 17v4"/>',
  db: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/>',
  sheet: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M4 9h16M4 15h16M10 3v18"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  case: '<path d="M7 3h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M14 3v5h5"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>',
};
function icon(name) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  el.setAttribute("viewBox", "0 0 24 24"); el.setAttribute("aria-hidden", "true"); el.classList.add("ico");
  el.innerHTML = ICONS[name] || ""; // constant markup from ICONS only
  return el;
}

/* [href, label, permission, icon, count key]. Each role sees its own queue first; admin pages sit last. */
const NAV = [
  ["", [["#/", "Home", null, "home"], ["#/audit", "Audit queue", "audit.decide", "audit", "audit"], ["#/payments", "Payments", "payment.release", "pay", "payments"],
        ["#/cases", "Work queue", null, "inbox", "cases"], ["#/tasks", "Tasks", null, "tasks", "tasks"], ["#/assistant", "Assistant", null, "spark"],
        ["#/soon/inbox", "Email inbox", null, "inbox", null, true]]],
  ["Records", [["#/crm", "Suppliers", null, "users"], ["#/reports", "Reports", "report", "chart"], ["#/notifications", "Notifications", null, "bell", "notes"], ["#/workflows", "How work flows", null, "flow"],
        ["#/soon/analytics", "Analytics", "report", "chart", null, true], ["#/soon/portal", "Supplier portal", null, "users", null, true]]],
  ["Administration", [["#/admin/users", "Users", "admin", "lock"], ["#/admin/sources", "Company systems", "admin", "db"], ["#/admin/tools", "Connected tools", "admin", "plug"], ["#/admin/import", "Import and export", "admin", "sheet"],
        ["#/soon/rules", "Approval rules", "admin", "flow", null, true]]],
];
const COUNTS = {};
const visible = (items) => items.filter(([, , perm]) => !perm || can(perm));
function navItems() { return NAV.flatMap(([grp, items]) => visible(items).map((i) => [grp, ...i])); }
function renderNav() {
  const ul = clear($("#nav"));
  for (const [grp, items] of NAV) {
    const vis = visible(items);
    if (!vis.length) continue;
    if (grp) ul.append(h("li", { class: "grp", text: grp }));
    for (const [href, label, , ico, key, later] of vis) {
      const n = key ? COUNTS[key] : 0;
      ul.append(h("li", {}, h("a", { href, title: later ? `${label} (coming soon)` : label, class: later ? "later" : null }, icon(ico), h("span", { class: "lbl", text: label }),
        later ? h("span", { class: "soon", text: "Soon" }) : n ? h("span", { class: "nav-n", "aria-label": `${n} waiting`, text: n > 999 ? "999+" : String(n) }) : null)));
    }
  }
  markNav();
}
function markNav() {
  const cur = (location.hash || "#/").replace(/^#\/cases\//, can("audit.decide") ? "#/audit/" : "#/cases/"); // an auditor opens cases from the audit queue
  for (const a of document.querySelectorAll("#nav a")) {
    const href = a.getAttribute("href");
    const on = href === "#/" ? cur === "#/" || cur === "#" : cur === href || cur.startsWith(href + "/") || cur.startsWith(href + "?");
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
}
/* counts on the nav come from the one dashboard read; refreshed on boot and every minute */
async function loadCounts() {
  let d; try { d = await api("/v1/dashboard"); } catch { return; }
  S.dash = d;
  const sum = (pred) => (d.by_state || []).filter(pred).reduce((a, r) => a + Number(r.n || 0), 0);
  COUNTS.audit = sum((r) => r.state === "awaiting_audit");
  COUNTS.cases = can("case.work") ? sum((r) => /exceptions|form_review|triage/.test(r.state)) : 0;
  COUNTS.payments = Number(((d.payments || []).find((p) => p.status === "queued") || {}).n || 0);
  const dep = (d.departments || []).find((x) => x.department === S.me.department);
  COUNTS.tasks = dep ? Number(dep.open || 0) : 0;
  renderNav();
}

async function boot() {
  try { S.me = await api("/v1/me"); } catch { return; }
  $("#signin").hidden = true; $("#app").hidden = false;
  const m = S.me;
  const COMPANY = { wwi: "Wide World Importers", nwt: "Northwind Traders" };
  $("#rail-co").textContent = COMPANY[m.tenant_id] || `Company ${m.tenant_id}`;
  const roleLine = `${m.role_title || human(m.role)}${m.department ? ", " + human(m.department) : ""}`;
  clear($("#who")).append(h("b", { text: m.display_name }), h("span", { text: roleLine }));
  $("#avatar").textContent = m.display_name.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  clear($("#user-info")).append(h("b", { text: m.display_name }), h("div", { class: "small muted", text: `${roleLine} · ${COMPANY[m.tenant_id] || m.tenant_id}` }));
  $("#top-upload").hidden = !can("write");
  renderDemoBar();
  setRail(localStorage.getItem("rail") === "mini");
  renderNav();
  loadNotes(); loadCounts(); loadAgentTitles();
  clearInterval(S.tick); S.tick = setInterval(() => { loadNotes(); loadCounts(); }, 60000);
  $("#ai-fab").hidden = false;
  if (!S.workflows) api("/v1/workflows").then((w) => { S.workflows = w; }).catch(() => {});
  route();
}

// ---------- notifications ----------
async function loadNotes() {
  try { S.notes = (await api("/v1/notifications?unread_only=true")).items || []; } catch { return; }
  const c = $("#bell-count");
  c.hidden = !S.notes.length; c.textContent = String(S.notes.length);
  COUNTS.notes = S.notes.length; renderNav();
  $("#bell").setAttribute("aria-label", `Notifications, ${S.notes.length} unread`);
}
function renderBell() {
  const pop = clear($("#bell-pop"));
  if (!S.notes.length) pop.append(h("p", { class: "foot muted", text: "Nothing new." }));
  else pop.append(h("ul", {}, S.notes.slice(0, 12).map((n) => h("li", {}, h("button", { type: "button", onclick: () => openNote(n) },
    h("div", { text: n.message }), h("div", { class: "small muted", text: `${n.case_id || ""} ${fmtDate(n.ts)}` }))))));
  add(pop, [h("div", { class: "foot spread" }, h("a", { href: "#/notifications", text: "All notifications", onclick: closeBell }),
    S.notes.length ? h("button", { class: "link", type: "button", text: "Mark all read", onclick: () => markRead(S.notes.map((n) => n.id)) }) : null)]);
}
async function markRead(ids) {
  if (!ids.length) return;
  await attempt(() => api("/v1/notifications/read", { method: "POST", body: { ids } }));
  await loadNotes(); renderBell();
}
async function openNote(n) {
  closeBell();
  await markRead([n.id]);
  if (n.case_id) location.hash = `#/cases/${encodeURIComponent(n.case_id)}`;
}
function closeBell() { $("#bell-pop").hidden = true; $("#bell").setAttribute("aria-expanded", "false"); }
$("#bell").addEventListener("click", () => {
  const pop = $("#bell-pop");
  if (!pop.hidden) return closeBell();
  renderBell(); pop.hidden = false; $("#bell").setAttribute("aria-expanded", "true");
});
function closeUser() { $("#user-pop").hidden = true; $("#user-btn").setAttribute("aria-expanded", "false"); }
$("#user-btn").addEventListener("click", () => {
  const open = $("#user-pop").hidden; closeBell(); $("#user-pop").hidden = !open; $("#user-btn").setAttribute("aria-expanded", String(open));
});
document.addEventListener("click", (e) => {
  if (!$("#bell-wrap").contains(e.target)) closeBell();
  if (!$("#user-wrap").contains(e.target)) closeUser();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("#bell-pop").hidden) { closeBell(); $("#bell").focus(); }
  else if (!$("#user-pop").hidden) { closeUser(); $("#user-btn").focus(); }
  else if (!$("#ai-pop").hidden) aiOpen(false);
  else if ($("#rail").classList.contains("open")) toggleRail(false);
});

// ---------- sidebar: collapse to icons (remembered), drawer on small screens ----------
function setRail(mini) {
  document.body.classList.toggle("rail-mini", mini);
  localStorage.setItem("rail", mini ? "mini" : "full");
  const b = $("#rail-toggle"); b.setAttribute("aria-label", mini ? "Expand sidebar" : "Collapse sidebar"); b.title = (mini ? "Expand" : "Collapse") + " sidebar ([)";
}
$("#rail-toggle").addEventListener("click", () => setRail(!document.body.classList.contains("rail-mini")));
const typing = (el) => el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable);
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); if (S.me) openCmd(); return; }
  if (e.key === "[" && !e.ctrlKey && !e.metaKey && !typing(document.activeElement) && S.me) setRail(!document.body.classList.contains("rail-mini"));
});

// ---------- command menu (Ctrl/Cmd+K): pages, a case id, or a search ----------
const CMD = { items: [], i: 0, back: null };
function cmdItems(q) {
  const t = q.trim(), lq = t.toLowerCase();
  const out = navItems().filter(([, , label]) => !lq || label.toLowerCase().includes(lq))
    .map(([grp, href, label, , ico]) => ({ label, hint: grp || "Go to", ico, go: () => { location.hash = href; } }));
  if (/^C-[0-9A-F]{4,}$/i.test(t)) out.unshift({ label: `Open case ${t.toUpperCase()}`, hint: "Case", ico: "case", go: () => { location.hash = `#/cases/${encodeURIComponent(t.toUpperCase())}`; } });
  if (t.length >= 2) out.push({ label: `Search for "${t}"`, hint: "Cases and documents", ico: "search", go: () => { location.hash = "#/search?q=" + encodeURIComponent(t); } });
  return out.slice(0, 12);
}
function drawCmd() {
  const ul = clear($("#cmd-list"));
  CMD.items = cmdItems($("#cmd-q").value); CMD.i = Math.min(CMD.i, Math.max(CMD.items.length - 1, 0));
  if (!CMD.items.length) ul.append(h("li", { class: "cmd-none", text: "No matches. Type two letters to search." }));
  CMD.items.forEach((it, i) => ul.append(h("li", { id: `cmd-${i}`, role: "option", "aria-selected": String(i === CMD.i), onmousedown: (e) => { e.preventDefault(); runCmd(i); } },
    icon(it.ico), h("span", { text: it.label }), h("small", { text: it.hint }))));
  $("#cmd-q").setAttribute("aria-activedescendant", CMD.items.length ? `cmd-${CMD.i}` : "");
}
function openCmd() {
  const d = $("#cmd"); if (d.open) return;
  CMD.back = document.activeElement; CMD.i = 0; $("#cmd-q").value = ""; drawCmd(); d.showModal(); $("#cmd-q").focus();
}
function runCmd(i) { const it = CMD.items[i]; $("#cmd").close(); if (it) it.go(); }
$("#cmd-q").addEventListener("input", () => { CMD.i = 0; drawCmd(); });
$("#cmd-q").addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); const n = CMD.items.length; if (n) { CMD.i = (CMD.i + (e.key === "ArrowDown" ? 1 : n - 1)) % n; drawCmd(); } }
  else if (e.key === "Enter") { e.preventDefault(); runCmd(CMD.i); }
});
$("#cmd").addEventListener("close", () => { if (CMD.back && CMD.back.focus) CMD.back.focus(); });
$("#cmd").addEventListener("click", (e) => { if (e.target === $("#cmd")) $("#cmd").close(); });
$("#cmd-open").addEventListener("click", openCmd);

// ---------- public demo: guided tour, then the product as a sample company ----------
let DEMO = null;
async function demoInfo() {
  if (!DEMO) DEMO = await fetch("/v1/demo").then((r) => r.ok ? r.json() : { enabled: false }).catch(() => ({ enabled: false }));
  return DEMO;
}
async function startDemo(user) {
  try {
    const out = await api("/v1/demo/session", { method: "POST", body: { user } });
    S.csrf = out.csrf; sessionStorage.setItem("csrf", out.csrf); sessionStorage.setItem("demo", "1");
    sessionStorage.removeItem("ai-conv"); AI.conv = null; AI.loaded = false; clear($("#ai-log"));
    if ($("#tour").open) $("#tour").close();
    if (location.hash && location.hash !== "#/") location.hash = "#/"; else S.me = null;
    await boot();
  } catch (e) { $("#signin-err").textContent = e.message; toast(e.message, true); }
}
async function renderDemoBar() {
  const on = sessionStorage.getItem("demo") === "1" && (await demoInfo()).tenant === S.me.tenant_id;
  $("#demo-bar").hidden = !on;
  if (!on) return;
  const sel = clear($("#demo-role"));
  for (const p of DEMO.people) sel.append(h("option", { value: p.user_id, selected: p.user_id === S.me.user_id,
    text: `${p.role_title}${p.department ? " (" + human(p.department) + ")" : ""}: ${p.display_name}` }));
}
$("#demo-role").addEventListener("change", (e) => startDemo(e.target.value));
$("#demo-replay").addEventListener("click", () => openTour(false));
$("#demo-exit").addEventListener("click", () => $("#signout").click());
$("#demo-tour").addEventListener("click", () => openTour(true));
$("#demo-skip").addEventListener("click", () => startDemo("admin"));

/* Six short steps. Pictures are built from plain elements and animated in CSS (reduced motion shows them still). */
const TOUR = [
  { t: "Welcome to QuietAudit", d: "Supplier paperwork in. Checked, explained decisions out.", art: () => h("div", { class: "art art-hello" },
      h("span", { class: "mark big", "aria-hidden": "true" }), h("div", { class: "orbit" }, ["PDF", "Scan", "Excel", "Voice"].map((x) => h("i", { text: x })))) },
  { t: "Any format becomes a case", d: "PDFs, photos, spreadsheets, even voice notes. Each one is read, sorted and routed.", art: () => h("div", { class: "art art-intake" },
      h("div", { class: "files" }, [["PDF", "invoice.pdf"], ["IMG", "receipt.jpg"], ["XLS", "statement.xlsx"], ["MP3", "voice-note.mp3"]].map(([k, n]) => h("div", { class: "file" }, h("b", { text: k }), n))),
      h("div", { class: "arrow" }), h("div", { class: "casecard" }, h("small", { text: "C-73B8DFAF47" }), h("b", { text: "Supplier invoice" }), h("span", { class: "badge b-sys", text: "Routed to Accounts payable" }))) },
  { t: "Every check shows its evidence", d: "Purchase order, contract price, bank details, sanctions. Each result points to the page it came from.", art: () => h("div", { class: "art art-checks" },
      [["ok", "Matches purchase order 524"], ["ok", "Price as in the contract"], ["warn", "Bank details changed"], ["ok", "Supplier not on sanctions list"]].map(([k, x]) =>
        h("div", { class: `chk ${k}` }, h("i", { "aria-hidden": "true" }), x, h("small", { text: "page 1" })))) },
  { t: "People decide, never the AI", d: "The system suggests. A clerk prepares, a different auditor approves, payments releases.", art: () => h("div", { class: "art art-flow" },
      h("div", { class: "suggest", text: "System suggests: Ready to pay" }),
      h("div", { class: "people" }, [["CC", "Clerk", "Prepared"], ["AA", "Auditor", "Approved"], ["PP", "Payments", "Released"]].map(([i, r, st]) =>
        h("div", { class: "who" }, h("span", { class: "avatar", text: i }), h("b", { text: r }), h("span", { class: "stamp approve", text: st }))))) },
  { t: "Ask, and get sources", d: "A read-only assistant answers from your records and cites every fact.", art: () => h("div", { class: "art art-chat" },
      h("div", { class: "bub u", text: "Which invoices are on hold, and why?" }), h("div", { class: "bub typing" }, h("i"), h("i"), h("i")),
      h("div", { class: "bub a" }, "3 are on hold: bank details changed on two, one total does not add up. ", h("span", { class: "cite", text: "[1] Invoice 2442, p.1" }))) },
  { t: "Choose who you are", d: "Every role sees its own work first. Switch any time from the bar at the top.", art: () => h("div", { class: "art art-roles" },
      [["admin", "Administrator", "Everything, plus users and systems"], ["manager", "Manager", "Overview, waivers, purchase orders"], ["clerk", "AP clerk", "Fix exceptions, review forms"],
       ["auditor", "Auditor", "Approve or reject invoices"], ["payments", "Payments", "Release approved payments"]].map(([u, r, x]) =>
        h("button", { type: "button", class: "role", onclick: () => startDemo(u) }, h("b", { text: r }), h("span", { text: x })))) },
];
const T = { i: 0, fresh: true };
function drawTour() {
  const step = TOUR[T.i], last = T.i === TOUR.length - 1;
  clear($("#tour-stage")).append(h("div", { class: "slide" }, step.art(), h("h2", { id: "tour-title", text: step.t }), h("p", { text: step.d })));
  $("#tour-count").textContent = `${T.i + 1} of ${TOUR.length}`;
  clear($("#tour-dots")).append(...TOUR.map((_, i) => h("i", { class: i === T.i ? "on" : i < T.i ? "done" : null })));
  $("#tour-back").hidden = T.i === 0;
  $("#tour-next").textContent = last ? (T.fresh ? "Start as Administrator" : "Close") : "Next";
  $("#tour-skip").textContent = T.fresh ? "Skip tutorial" : "Close";
}
function openTour(fresh) { T.i = 0; T.fresh = fresh; drawTour(); $("#tour").showModal(); $("#tour-next").focus(); }
function tourStep(n) { const i = T.i + n; if (i < 0) return; if (i >= TOUR.length) return T.fresh ? startDemo("admin") : $("#tour").close(); T.i = i; drawTour(); }
$("#tour-next").addEventListener("click", () => tourStep(1));
$("#tour-back").addEventListener("click", () => tourStep(-1));
$("#tour-skip").addEventListener("click", () => { if (T.fresh) startDemo("admin"); else $("#tour").close(); });
$("#tour").addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight") { e.preventDefault(); tourStep(1); } else if (e.key === "ArrowLeft") { e.preventDefault(); tourStep(-1); }
});

// "Coming soon": parts of the product that are not built yet, marked honestly where people would look for them
const chip = () => h("span", { class: "soon", text: "Coming soon" });
const SOON = {
  inbox: ["Email inbox", "Forward supplier emails to one address. Each attachment becomes a case, linked to the email it came in.", "Today: add files on the Add documents page, or connect a system."],
  analytics: ["Analytics", "Charts and trends: spend by supplier, exceptions by check, time to approve, and ageing over time.", "Today: the Reports page has every figure as a table you can download."],
  portal: ["Supplier portal", "Suppliers sign in to send invoices, see where each one is, and answer questions without email.", "Today: your team adds the supplier's documents for them."],
  rules: ["Approval rules", "Change approval limits, required checks and who signs off, from this screen, with a second administrator's approval.", "Today: rules are set in the company configuration; How work flows shows them."],
};
function viewSoon(parts) {
  const [t, what, today] = SOON[parts[0]] || ["Coming soon", "This part is not built yet.", ""];
  return h("div", { class: "soon-page" }, h("span", { class: "soon", text: "Coming soon" }), h("h1", { text: t }), h("p", { text: what }), h("p", { class: "muted", text: today }),
    h("a", { class: "btn quiet", href: "#/", text: "Back to Home" }));
}

// ---------- mobile menu ----------
function toggleRail(open) {
  $("#rail").classList.toggle("open", open);
  $("#menu-btn").setAttribute("aria-expanded", String(open));
}
$("#menu-btn").addEventListener("click", () => toggleRail(!$("#rail").classList.contains("open")));
$("#nav").addEventListener("click", (e) => { if (e.target.closest("a")) toggleRail(false); });

$("#search-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = $("#search-q").value.trim();
  if (q.length >= 2) location.hash = "#/search?q=" + encodeURIComponent(q);
});

// ---------- assistant: shared pieces (popup + full page) ----------
const AGENT_TITLES = {};  // name -> title, from the server's agent list (filled at sign-in)
const loadAgentTitles = () => api("/v1/assistant/agents").then((i) => { for (const a of i.agents) AGENT_TITLES[a.name] = a.title; }).catch(() => {});
const agentTitle = (n) => AGENT_TITLES[n] || n;

/* Enter sends, Shift+Enter is a new line; IME composition (e.g. Hindi, Chinese input) never sends. Grows with the text. */
function wireComposer(form, ta) {
  const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 160) + "px"; ta.style.overflowY = ta.scrollHeight > 160 ? "auto" : "hidden"; };
  ta.addEventListener("input", grow);
  ta.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    if (e.isComposing || e.keyCode === 229 || e.repeat) return;
    form.requestSubmit();
  });
  return () => { ta.value = ""; grow(); };
}

function citeList(cites) {
  if (!cites || !cites.length) return null;
  return h("ol", { class: "cites" }, cites.map((c) => h("li", {}, h("span", { class: "n", text: `[${c.n}]` }), " ",
    c.case_id ? h("a", { href: `#/cases/${encodeURIComponent(c.case_id)}`, text: c.case_id }) : null,
    c.filename ? ` ${c.filename}${c.page ? ", page " + c.page : ""}${c.section ? ", " + c.section : ""}` : "",
    h("span", { class: "badge b-plain", text: `${agentTitle(c.agent || "")} · ${c.tool || c.kind}` }),
    c.untrusted ? h("span", { class: "badge b-warn", text: "external agent" }) : null,
    h("div", { class: "muted", text: (c.text || "").slice(0, 260) }))));
}

function traceBox(agents, models) {
  if (!agents || !agents.length) return null;
  return h("details", { class: "trace" }, h("summary", { text: `How this was answered: ${agents.map((a) => agentTitle(a.agent)).join(", ")}` }),
    (models || []).length ? h("p", { class: "small muted", text: `Models: ${[...new Set(models.map((m) => m.split(": ")[1]))].join(", ")}` }) : null,
    h("ul", {}, agents.map((a) => h("li", {}, h("strong", { text: agentTitle(a.agent) }), a.external ? " (external, A2A)" : "",
      a.instruction ? h("div", { class: "small muted", text: `Task: ${a.instruction}` }) : null,
      h("ul", {}, (a.calls || []).map((c) => h("li", {}, h("code", { text: c.tool }), c.args ? ` ${JSON.stringify(c.args)}` : "",
        " ", h("span", { class: `badge ${c.ok ? "b-ok" : "b-bad"}`, text: c.ok ? `${c.results ?? ""} result(s)`.trim() : (c.error || "failed") }))))))));
}

function msgAssistant(text, d) {
  d = d || {};
  return h("div", { class: "msg a" },
    h("div", { class: "meta" }, "Assistant", d.mode === "model" ? h("span", { class: "badge b-sys", text: "AI answer" })
      : d.mode === "extractive" ? h("span", { class: "badge b-plain", text: "facts only" }) : null),
    h("div", { class: "body", text }),
    (d.recommendations || []).length ? h("div", { class: "recs" }, h("strong", { text: "Recommended (a person decides)" }),
      h("ul", {}, d.recommendations.map((r) => h("li", {}, h("a", { href: `#/cases/${encodeURIComponent(r.case_id)}`, text: r.case_id }),
        ` — ${r.action.replace(/_/g, " ")}: ${r.reason} `, h("span", { class: "muted", text: r.citations.map((n) => `[${n}]`).join("") }))))) : null,
    (d.proposals || []).filter((p) => p.kind === "open_case").length ? h("div", { class: "props" }, d.proposals.filter((p) => p.kind === "open_case").map((p) =>
      h("a", { class: "btn quiet", href: `#/cases/${encodeURIComponent(p.case_id)}`, text: p.label, title: p.note }))) : null,
    d.mode === "model" ? citeList(d.citations)
      : (d.citations || []).length ? h("details", { class: "trace" }, h("summary", { text: `Sources (${d.citations.length})` }), citeList(d.citations)) : null,
    traceBox(d.agents, d.models));
}
const msgUser = (text) => h("div", { class: "msg u" }, h("div", { class: "body", text }));

function msgPending() {
  const steps = h("ol", { class: "progress" }, h("li", { text: "Orchestrator is planning" }));
  const el = h("div", { class: "msg a pending" }, h("div", { class: "meta" }, "Assistant", h("span", { class: "dots", "aria-hidden": "true" }, h("i"), h("i"), h("i"))), steps);
  el.onEvent = (ev) => {
    if (ev.type === "route") steps.replaceChildren(h("li", { text: ev.agents.length ? `Plan: ${ev.agents.map(agentTitle).join(", ")}` : "Answering directly" }));
    else if (ev.type === "agent_start") steps.append(h("li", { text: `${agentTitle(ev.agent)}: ${ev.instruction || "reading records"}` }));
    else if (ev.type === "agent_done") steps.lastChild.textContent = `${agentTitle(ev.agent)}: ${(ev.calls || []).map((c) => c.tool + (c.ok ? " ✓" : " ✗")).join(", ") || "nothing to read"}`;
    else if (ev.type === "composing") steps.append(h("li", { text: `Orchestrator is checking ${ev.facts} fact(s) and deciding` }));
  };
  return el;
}

async function newConversation() { return (await api("/v1/assistant/conversations", { method: "POST", body: {} })).conversation_id; }

async function streamTurn(conv, text, onEvent) {
  const r = await fetch(`/v1/assistant/conversations/${conv}/stream`, { method: "POST", credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": S.csrf || "" }, body: JSON.stringify({ text }) });
  if (r.status === 401) { showSignIn(S.me ? "Your session ended. Sign in again." : ""); throw new ApiError(401, null); }
  if (!r.ok) throw new ApiError(r.status, await r.json().catch(() => null));
  const reader = r.body.getReader(), dec = new TextDecoder();
  let buf = "", final = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (!line.startsWith("data: ")) continue;
      const ev = JSON.parse(line.slice(6));
      if (ev.type === "error") throw new ApiError(400, ev);
      if (ev.type === "done") final = ev; else onEvent(ev);
    }
  }
  if (!final) throw new Error("The assistant did not finish. Try again.");
  return final;
}

/* One exchange in a log element: user bubble, live progress, then the answer. Returns the conversation id. */
async function exchange(log, conv, text) {
  conv = conv || await newConversation();
  log.querySelector(".ai-empty")?.remove();
  log.append(msgUser(text));
  const pending = msgPending();
  log.append(pending); log.scrollTop = log.scrollHeight;
  try {
    const done = await streamTurn(conv, text, (ev) => { pending.onEvent(ev); log.scrollTop = log.scrollHeight; });
    pending.replaceWith(msgAssistant(done.answer, done));
  } catch (e) {
    pending.replaceWith(h("div", { class: "msg a" }, h("p", { class: "err", text: e.message })));
  }
  log.scrollTop = log.scrollHeight;
  return conv;
}

function suggestions(onPick) {
  const id = S.caseId;
  const qs = id ? [`Why is ${id} in its current state?`, `What happens next on ${id}?`, "What payments are due this week?"]
    : ["What payments are due this week?", "Which cases are open?", "What does our policy say about price tolerance?", "What is still open on PO 12?"];
  return h("div", { class: "ai-empty" },
    h("p", { text: id ? `Ask about case ${id}, or anything in your records.` : "Ask in plain words. Agents read your live records and cite every fact." }),
    h("div", { class: "chips" }, qs.map((q) => h("button", { class: "chip", type: "button", text: q, onclick: () => onPick(q) }))));
}

// ---------- assistant popup ----------
const AI = { conv: sessionStorage.getItem("ai-conv"), loaded: false, busy: false };
const aiReset = wireComposer($("#ai-form"), $("#ai-q"));

async function aiLoad() {
  const log = clear($("#ai-log"));
  AI.loaded = true;
  if (AI.conv) {
    try {
      const c = await api(`/v1/assistant/conversations/${AI.conv}`);
      for (const t of c.turns.slice(-12)) log.append(t.role === "user" ? msgUser(t.content) : msgAssistant(t.content, t.data));
    } catch { AI.conv = null; sessionStorage.removeItem("ai-conv"); }
  }
  if (!log.children.length) log.append(suggestions(aiSend));
  log.scrollTop = log.scrollHeight;
}

function aiOpen(open) {
  const pop = $("#ai-pop"), fab = $("#ai-fab");
  if (pop.hidden === !open) return;  // already in that state
  pop.hidden = !open;
  fab.setAttribute("aria-expanded", String(open));
  fab.classList.toggle("on", open);
  if (!open) return;
  $("#ai-full").href = AI.conv ? `#/assistant/${AI.conv}` : "#/assistant";
  if (!AI.loaded) aiLoad();
  else if (!AI.conv) clear($("#ai-log")).append(suggestions(aiSend));  // page changed: case-aware suggestions
  $("#ai-q").focus();
}

async function aiSend(text) {
  text = (text || "").trim();
  if (text.length < 2 || AI.busy) return;
  AI.busy = true; aiReset(); $("#ai-form .send").disabled = true;
  try {
    AI.conv = await exchange($("#ai-log"), AI.conv, text);
    sessionStorage.setItem("ai-conv", AI.conv);
    $("#ai-full").href = `#/assistant/${AI.conv}`;
  } finally { AI.busy = false; $("#ai-form .send").disabled = false; $("#ai-q").focus(); }
}

$("#ai-fab").addEventListener("click", () => aiOpen($("#ai-pop").hidden));
$("#ai-close").addEventListener("click", () => { aiOpen(false); $("#ai-fab").focus(); });
$("#ai-full").addEventListener("click", () => aiOpen(false));
$("#ai-new").addEventListener("click", () => { AI.conv = null; sessionStorage.removeItem("ai-conv"); $("#ai-full").href = "#/assistant"; clear($("#ai-log")).append(suggestions(aiSend)); $("#ai-q").focus(); });
$("#ai-form").addEventListener("submit", (e) => { e.preventDefault(); aiSend($("#ai-q").value); });
document.addEventListener("keydown", (e) => {
  if (e.key === "/" && (e.ctrlKey || e.metaKey) && S.me && !$("#ai-fab").hidden) { e.preventDefault(); aiOpen($("#ai-pop").hidden); }
});

// ---------- routing ----------
function parseHash() {
  const raw = (location.hash || "#/").slice(1);
  const [path, qs] = raw.split("?");
  return { parts: path.split("/").filter(Boolean).map(decodeURIComponent), params: new URLSearchParams(qs || "") };
}
const ROUTES = {
  "": viewHome, cases: viewCases, audit: viewAudit, tasks: viewTasks, payments: viewPayments, notifications: viewNotifications,
  assistant: viewAssistant, search: viewSearch, soon: viewSoon, reports: viewReports, workflows: viewWorkflows, upload: viewUpload, crm: viewCrm, admin: viewAdmin,
};
async function route() {
  if (!S.me) return;
  markNav();
  const { parts, params } = parseHash();
  S.caseId = parts[0] === "cases" && parts[1] ? parts[1] : null;
  const onAssistant = parts[0] === "assistant";
  $("#ai-fab").hidden = onAssistant;
  if (onAssistant) aiOpen(false);
  const main = clear($("#main"));
  const fn = ROUTES[parts[0] || ""] || viewNotFound;
  main.append(h("div", { class: "loading", "aria-busy": "true" }, h("span", { class: "sr-only", text: "Loading" }), h("i"), h("i"), h("i")));
  try {
    const node = await fn(parts.slice(1), params);
    clear(main).append(node);
  } catch (e) {
    if (e.status === 401) return;
    clear(main).append(h("h1", { text: "This page could not load" }), h("p", { class: "err", text: e.message }),
      e.requestId ? h("p", { class: "small muted", text: `Request ${e.requestId}` }) : "");
  }
  const h1 = main.querySelector("h1");
  document.title = (h1 ? h1.textContent + " · " : "") + "QuietAudit";
}
window.addEventListener("hashchange", () => { route(); $("#main").focus({ preventScroll: true }); window.scrollTo(0, 0); });

function viewNotFound() { return h("div", {}, h("h1", { text: "Page not found" }), h("p", {}, h("a", { href: "#/", text: "Go home" }))); }
const head = (title, ...right) => h("div", { class: "page-head" }, h("h1", { text: title }), right.length ? h("div", { class: "row" }, right) : null);

// ---------- generic renderers ----------
const CASE_LINK = (id) => h("a", { href: `#/cases/${encodeURIComponent(id)}`, text: id });
function stateBadge(state) {
  const s = String(state || "");
  const cls = /released|approved|closed|resolved|filed|done|paid/.test(s) ? "b-ok" : /reject|cancel/.test(s) ? "b-bad"
    : /exception|hold|disput|triage|overdue/.test(s) ? "b-warn" : /verif|pre_audit|received/.test(s) ? "b-sys" : "b-plain";
  return h("span", { class: `badge ${cls}`, text: human(s) });
}
function prioBadge(p) {
  if (!p) return "";
  const cls = p === "critical" ? "b-bad" : p === "high" ? "b-warn" : "b-plain";
  return h("span", { class: `badge ${cls}`, text: `${human(p)} priority` });
}
function dueCell(row) {
  if (!row.due_at && !row.due_date) return "";
  const d = row.due_at || row.due_date;
  return h("span", {}, fmtDate(d), row.overdue ? [" ", h("span", { class: "badge b-bad", text: "Overdue" })] : null);
}
function recBadge(r) {
  if (!r) return "";
  const cls = /pay|clean|approve/.test(r) ? "b-ok" : /reject/.test(r) ? "b-bad" : "b-warn";
  return h("span", { class: `badge ${cls}`, title: "System recommendation", text: `Suggests: ${human(r)}` });
}
/* table(rows, cols) where cols = [[key, label, fmt?]]; without cols, every scalar key of the first row */
function table(rows, cols, { caption, empty = "Nothing here." } = {}) {
  if (!rows || !rows.length) return h("div", { class: "empty", text: empty });
  cols = cols || Object.keys(rows[0]).map((k) => [k, human(k)]);
  const fmt = (k, r) => {
    const v = r[k];
    if (k === "case_id" && v) return CASE_LINK(v);
    if (k === "state") return stateBadge(v);
    if (k === "priority") return prioBadge(v);
    if (k === "recommendation") return recBadge(v);
    if (k === "due_at" || k === "due_date") return dueCell(r);
    if (k === "amount") return money(v, r.currency);
    if ((k === "workflow" || k === "department" || k === "flag") && typeof v === "string") return human(v);
    return val(v);
  };
  const numeric = (k) => /^(amount|n|total|open|overdue|critical|count|cases|contacts)$/.test(k);
  return h("div", { class: "tbl-wrap" }, h("table", {}, caption ? h("caption", { text: caption }) : null,
    h("thead", {}, h("tr", {}, cols.map(([k, l]) => h("th", { scope: "col", class: numeric(k) ? "num" : null, text: l })))),
    h("tbody", {}, rows.map((r) => h("tr", r.case_id ? { class: "rowlink", onclick: (e) => {
      if (!e.target.closest("a,button,input,select,label,summary")) location.hash = `#/cases/${encodeURIComponent(r.case_id)}`; } } : {},
      cols.map(([k, l, f]) => h("td", { "data-label": l, class: [numeric(k) ? "num" : "", /(_at|_date|_id|^ts|^amount|^state|^priority|^status|^recommendation|^workflow|^department|^kind)$/.test(k) ? "nw" : ""].join(" ").trim() || null }, f ? f(r) : fmt(k, r))))))));
}
function kv(obj, skip = []) {
  return h("dl", { class: "kv" }, Object.entries(obj || {}).filter(([k]) => !skip.includes(k))
    .map(([k, v]) => [h("dt", { text: human(k) }), h("dd", {}, val(v))]));
}
/* dashboard-style: numbers as tiles, arrays of objects as tables, nested objects recurse */
function generic(obj) {
  const tiles = [], rest = [];
  for (const [k, v] of Object.entries(obj || {})) {
    if (k === "request_id") continue;
    if (Array.isArray(v) && !v.length) { rest.push(h("h2", { text: human(k) }), h("p", { class: "muted", text: "None." })); continue; }
    if (typeof v === "number" || (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)))
      tiles.push(h("div", { class: "stat" }, h("div", { class: "n", text: String(v) }), h("div", { class: "l", text: human(k) })));
    else if (Array.isArray(v)) rest.push(h("h2", { text: human(k) }), v.length && typeof v[0] === "object" ? table(v) : h("p", {}, val(v)));
    else if (v && typeof v === "object") rest.push(h("h2", { text: human(k) }), generic(v));
    else if (v != null) rest.push(h("p", {}, h("b", { text: human(k) + ": " }), String(v)));
  }
  return h("div", {}, tiles.length ? h("div", { class: "stats" }, tiles) : null, rest);
}
function qs(params) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== "" && v != null && v !== false) u.set(k, v);
  return u.toString();
}
function sel(id, label, options, value) {
  return h("div", {}, h("label", { for: id, text: label }),
    h("select", { id, name: id }, options.map(([v, l]) => h("option", { value: v, text: l, selected: String(v) === String(value ?? "") }))));
}
async function workflows() { if (!S.workflows) S.workflows = await api("/v1/workflows"); return S.workflows; }

// ---------- home ----------
async function viewHome() {
  const d = await api("/v1/dashboard");
  const m = S.me, hr = new Date().getHours();
  const hello = `${hr < 12 ? "Good morning" : hr < 18 ? "Good afternoon" : "Good evening"}, ${m.display_name.split(" ")[0]}`;
  const count = (pred) => (d.by_state || []).filter(pred).reduce((a, r) => a + Number(r.n || 0), 0);
  const tiles = [];
  const kpi = (n, l, href, sub, tone) => tiles.push(h("a", { class: `kpi${tone && Number(n) ? " " + tone : ""}`, href },
    h("span", { class: "kpi-l", text: l }), h("span", { class: "kpi-n", text: String(n) }), sub ? h("span", { class: "kpi-s", text: sub }) : null));
  const primary = [];
  const overview = ["admin", "manager"].includes(m.role);
  if (overview && !can("audit.decide")) kpi(count((r) => r.state === "awaiting_audit"), "Waiting for audit", "#/audit?state=awaiting_audit", "With the auditors");
  if (overview && !can("case.work")) kpi(count((r) => /exceptions|form_review|triage/.test(r.state)), "Need a clerk", "#/cases?open_only=true", "Exceptions, forms, triage");
  if (overview) { const q = (d.payments || []).find((p) => p.status === "queued"); if (!can("payment.release")) kpi(q ? q.n : 0, "Payments queued", "#/payments", q ? `Total ${q.amount}` : "Queue is empty"); }
  if (can("audit.decide")) { kpi(count((r) => r.state === "awaiting_audit"), "Waiting for your audit", "#/audit", "Approve, reject or return"); primary.push(h("a", { class: "btn", href: "#/audit", text: "Open audit queue" })); }
  if (can("case.work")) kpi(count((r) => /exceptions|form_review|triage/.test(r.state)), "Need a clerk", "#/cases?open_only=true", "Exceptions, forms, triage");
  if (can("payment.release")) {
    const q = (d.payments || []).find((p) => p.status === "queued");
    kpi(q ? q.n : 0, "Payments to release", "#/payments", q ? `Total ${q.amount}` : "Queue is empty");
    primary.push(h("a", { class: "btn", href: "#/payments", text: "Review payments" }));
  }
  if (m.department) {
    const dep = (d.departments || []).find((x) => x.department === m.department);
    if (dep) { kpi(dep.open, `Open ${human(m.department)} tasks`, `#/tasks?department=${m.department}`); kpi(dep.overdue, "Overdue tasks", `#/tasks?department=${m.department}`, "Past their due date", "bad"); }
  }
  if (typeof d.on_hold === "number") kpi(d.on_hold, "On hold", "#/cases?state=on_hold", "Waiting on a fix or reply", "warn");
  if (can("write")) primary.push(h("a", { class: "btn quiet", href: "#/upload" }, icon("upload"), "Add documents"));

  const side = [];
  const flags = (d.risk_flags || []).slice(0, 6);
  if (flags.length) side.push(h("section", { class: "card" }, h("h2", { text: "Top risk flags" }),
    h("ul", { class: "plain" }, flags.map((f) => h("li", { class: "spread" }, h("span", { text: human(f.flag) }), h("b", { text: String(f.n) }))))));
  const recs = d.recommendations || [];
  if (recs.length) side.push(h("section", { class: "card" }, h("h2", { text: "Payment requests by suggestion" }),
    h("ul", { class: "plain" }, recs.map((r) => h("li", { class: "spread" }, recBadge(r.recommendation === "n/a" ? "" : r.recommendation) || h("span", { class: "muted", text: "Not checked yet" }), h("b", { text: String(r.n) }))))));

  const wrap = h("div", { class: "home" }, h("section", { class: "hero" }, h("div", { class: "page-head" },
    h("div", {}, h("h1", { text: hello }), h("p", { class: "sub", text: homeIntro(m) })), primary.length ? h("div", { class: "row" }, primary) : null)));
  if (tiles.length) wrap.append(h("div", { class: "kpis" }, tiles));
  if (can("admin") || can("finding.waive")) { const sc = await supplierChangesPanel(); if (!sc.querySelector(".empty")) wrap.append(sc); }
  wrap.append(h("div", { class: "split" },
    h("section", {}, h("div", { class: "sec-head" }, h("h2", { text: "Recently updated" }), h("a", { href: "#/cases", text: "View all" })),
      table(d.recent, [["case_id", "Case"], ["title", "Title"], ["state", "State"], ["amount", "Amount"], ["recommendation", "Suggests"], ["updated_at", "Updated"]],
        { empty: "No cases yet. Add documents to open the first one." })),
    side.length ? h("aside", { class: "side" }, side) : null));
  wrap.append(h("details", { class: "more" }, h("summary", { text: "Breakdown by kind of work and state" }),
    table((d.by_state || []).map((r) => ({ workflow: r.workflow, state: r.state, n: r.n })), [["workflow", "Kind of work"], ["state", "State"], ["n", "Cases"]])));
  return wrap;
}
function homeIntro(m) {
  return {
    ap_clerk: "Fix exceptions and review forms so invoices can go to audit.",
    auditor: "Approve, reject or return audited invoices. You cannot approve work you prepared.",
    payments: "Release audited payments in the payment system, then record it here. This system never moves money.",
    dept_staff: "Work your department's tasks: goods checks, stock issues and hazards.",
    manager: "Waive soft findings, approve purchase orders and reopen cases when needed.",
    admin: "Manage users, your company's systems, connected tools and imports.",
  }[m.role] || "";
}

// ---------- work queue ----------
async function viewAudit(_, params) { if (!params.has("state")) params.set("state", "awaiting_audit"); return viewCases([], params, "Audit queue"); }
async function viewCases(_, params, title = "Work queue") {
  const wf = await workflows();
  const p = Object.fromEntries(params);
  const audit = title === "Audit queue", base = audit ? "#/audit?" : "#/cases?";
  const limit = 50, offset = Number(p.offset || 0);
  const data = await api("/v1/cases?" + qs({ state: p.state, workflow: p.workflow, department: p.department, q: p.q, mine: p.mine, open_only: p.open_only, limit, offset }));
  const allStates = [...new Set(Object.values(wf.workflows).flatMap((w) => Object.keys(w.states)))].sort();
  const views = audit ? [["Waiting for audit", { state: "awaiting_audit" }], ["Assigned to me", { state: "awaiting_audit", mine: "true" }], ["All cases", { state: "" }]]
    : [["Open", { open_only: "true" }], ["Assigned to me", { mine: "true", open_only: "true" }], ["On hold", { state: "on_hold" }], ["All", {}]];
  const cur = (v) => ["state", "mine", "open_only"].every((k) => (v[k] || "") === (p[k] || "")) && !p.workflow && !p.department;
  const tabs = h("nav", { class: "seg", "aria-label": "Views" }, views.map(([l, v]) =>
    h("a", { href: base + qs({ ...v, q: p.q }), "aria-current": cur(v) ? "page" : null, text: l })));
  const find = h("form", { class: "find", role: "search" }, h("label", { for: "f-q", class: "sr-only", text: "Find in this list" }),
    icon("search"), h("input", { id: "f-q", name: "q", type: "search", placeholder: "Case, title or supplier", value: p.q || "" }));
  find.addEventListener("submit", (e) => { e.preventDefault(); const n = new URLSearchParams(params); n.delete("offset"); n.set("q", e.target.q.value.trim()); location.hash = base + qs(Object.fromEntries(n)); });
  const nAdv = ["workflow", "department"].filter((k) => p[k]).length + (views.some(([, v]) => cur(v)) ? 0 : ["state", "mine", "open_only"].filter((k) => p[k]).length);
  const form = h("form", { class: "filters" },
    sel("f-workflow", "Kind of work", [["", "All"], ...Object.entries(wf.workflows).map(([k, w]) => [k, w.title])], p.workflow),
    sel("f-state", "State", [["", "Any"], ...allStates.map((s) => [s, human(s)])], p.state),
    sel("f-department", "Department", [["", "Any"], ...Object.entries(wf.departments || {}).map(([k, v]) => [k, typeof v === "string" ? v : human(k)])], p.department),
    h("label", { class: "inline" }, h("input", { type: "checkbox", name: "mine", checked: p.mine === "true" }), "Mine only"),
    h("label", { class: "inline" }, h("input", { type: "checkbox", name: "open_only", checked: p.open_only === "true" }), "Open only"),
    h("button", { class: "btn", type: "submit", text: "Apply" }),
    nAdv ? h("a", { href: base, class: "small", text: "Clear filters" }) : null);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    location.hash = base + qs({ q: p.q, workflow: f["f-workflow"].value, state: f["f-state"].value,
      department: f["f-department"].value, mine: f.mine.checked ? "true" : "", open_only: f.open_only.checked ? "true" : "" });
  });
  const go = (off) => { const n = new URLSearchParams(params); n.set("offset", off); location.hash = base + n; };
  const shown = data.items.length;
  return h("div", {}, head(title, can("write") && !audit ? h("a", { class: "btn", href: "#/upload" }, icon("upload"), "Add documents") : null),
    h("div", { class: "toolbar" }, tabs, find,
      h("details", { class: "filter-pop", open: nAdv > 0 }, h("summary", { class: "btn quiet" }, "Filters", nAdv ? h("span", { class: "nav-n", text: String(nAdv) }) : null), form),
      audit ? null : h("button", { class: "btn quiet", type: "button", disabled: true, title: "Select several cases and act on them together" }, "Bulk actions", chip())),
    table(data.items, [["case_id", "Case"], ["title", "Title"], ["workflow", "Kind", (r) => (wf.workflows[r.workflow] || {}).title || r.workflow],
      ["state", "State"], ["priority", "Priority"], ["due_at", "Due"], ["amount", "Amount"], ["recommendation", "Suggests"],
      ["risk_flags", "Risk flags", (r) => (r.risk_flags || []).map((f) => h("span", { class: "badge b-warn", text: human(f) })).reduce((a, x) => (a.push(x, " "), a), [])],
      ["owner", "Assigned to"]], { empty: p.q || nAdv ? "No cases match these filters." : "Nothing here right now." }),
    h("div", { class: "pager" }, h("span", { class: "small muted", text: shown ? `Showing ${offset + 1}–${offset + shown}` : "" }),
      offset > 0 ? h("button", { class: "btn quiet", type: "button", text: "Previous", onclick: () => go(Math.max(0, offset - limit)) }) : null,
      data.has_more ? h("button", { class: "btn quiet", type: "button", text: "Next", onclick: () => go(offset + limit) }) : null));
}

// ---------- case detail ----------
async function viewCase(id) {
  const d = await api(`/v1/cases/${encodeURIComponent(id)}`);
  const c = d.case, wf = d.workflow || {};
  const reload = () => route();
  const root = h("div", {});
  const auditing = can("audit.decide");
  const next = auditing ? await nextToAudit(c.case_id) : null;
  if (/^(received|verifying|pre_audit)$/.test(c.state) || (c.state === "approved" && c.workflow !== "purchase_order")) refreshWhenMoved(c);

  // header
  root.append(h("nav", { class: "crumbs", "aria-label": "Breadcrumb" }, h("a", { href: auditing ? "#/audit" : "#/cases", text: auditing ? "Audit queue" : "Work queue" }), h("span", { "aria-hidden": "true", text: "/" }), h("span", { text: c.case_id }),
    next ? h("a", { href: `#/cases/${encodeURIComponent(next)}`, class: "next", text: "Next in queue" }) : null));
  add(root, [h("div", { class: "case-head" },
    h("div", {}, h("h1", { text: c.title || c.case_id }),
      h("div", { class: "case-meta" }, h("span", { class: "mono", text: c.case_id }), h("span", { text: wf.title || c.workflow }),
        wf.department ? h("span", { text: typeof wf.department === "string" ? wf.department : human(c.department) }) : null,
        prioBadge(c.priority), c.due_at ? h("span", {}, "Due ", dueCell(c)) : null, c.supplier_id ? h("span", { text: `Supplier ${c.supplier_id}` }) : null)),
    h("div", {}, c.amount != null ? h("div", { class: "amount", text: money(c.amount, c.currency) }) : null, ownerBox(d, reload)))]);
  add(root, [h("p", { class: "state-line" }, stateBadge(c.state), " ", h("b", { text: wf.state_meaning || "" }),
    c.hold_reason ? h("span", { class: "err", text: ` On hold: ${c.hold_reason}` }) : null)]);

  // recommendation vs human decisions
  const chk = d.checks || {};
  const rec = chk.recommendation || c.recommendation;
  const flags = c.risk_flags || [];
  const slip = h("section", { class: "slip", "aria-labelledby": "slip-h" },
    h("div", { class: "who-said", id: "slip-h", text: "System recommendation. It informs; a person decides." }),
    h("div", { class: "rec", text: rec ? human(rec) : "No recommendation yet" }),
    chk.run_no ? h("div", { class: "small muted", text: `From check run ${chk.run_no}${chk.created_at ? ", " + fmtDate(chk.created_at) : ""}` }) : null,
    flags.length ? h("div", { class: "flags" }, flags.map((f) => h("span", { class: "badge b-warn", text: human(f) }))) : null,
    c.state === "awaiting_audit" ? agentNote(d) : null);
  const signoff = h("section", { class: "signoff", "aria-labelledby": "so-h" }, h("div", { class: "who-said", id: "so-h", text: "Human decisions" }),
    stamps(d.approvals), actionBar(d, reload));
  root.append(h("div", { class: "decide" }, slip, signoff));

  // tabs
  const findings = chk.findings || [];
  const tabs = [
    ["evidence", "Evidence", () => evidenceTab(d)],
    ["form", `Form review${d.form ? "" : " (none)"}`, () => formTab(d, reload)],
    ["checks", `Checks (${findings.filter((f) => !f.waived).length})`, () => checksTab(d, reload)],
    ["history", "History", () => historyTab(d)],
    ["approvals", "Approvals and payment", () => approvalsTab(d)],
    ["agent", "Agent pre-audit", () => agentTab(d)],
    ["tasks", `Tasks (${(d.tasks || []).length})`, () => table(d.tasks, [["task_id", "Task"], ["title", "Title"], ["department", "Department"], ["status", "Status"], ["priority", "Priority"], ["due_at", "Due"], ["assignee", "Assignee"]], { empty: "No department tasks on this case." })],
  ];
  if (d.untrusted_content) root.append(h("p", { class: "small muted", text: String(d.untrusted_content) }));
  root.append(tabbed(tabs, "case"));
  return root;
}
/* the next case waiting for an audit decision, most urgent first (null when this is the only one) */
async function nextToAudit(id) {
  const q = await api("/v1/cases?" + qs({ state: "awaiting_audit", limit: 200 })).catch(() => ({ items: [] }));
  const ids = q.items.map((r) => r.case_id), rest = ids.filter((x) => x !== id);
  return ids[ids.indexOf(id) + 1] || rest[0] || null;
}
/* the system is working on this case: look again every 2 seconds for a minute, and redraw once it has moved */
function refreshWhenMoved(c, tries = 30) {
  setTimeout(async () => {
    if (S.caseId !== c.case_id || !tries) return;
    const now = await api(`/v1/cases/${encodeURIComponent(c.case_id)}`).catch(() => null);
    if (S.caseId !== c.case_id) return;
    if (now && now.case.state !== c.state && !$("#dlg").open) route(); else refreshWhenMoved(c, tries - 1);
  }, 2000);
}
function agentNote(d) {
  const e = (d.timeline || []).filter((x) => x.action === "pre_audit_done").pop();
  if (!e || !e.data || !(e.data.summary || []).length) return null;
  return h("div", { class: "agent-note" }, h("h3", { text: "Agent's pre-audit summary" }),
    e.data.narrative ? h("p", { text: e.data.narrative }) : null,
    h("ul", { class: "small" }, e.data.summary.map((x) => h("li", { text: x }))));
}
function ownerBox(d, reload) {
  const c = d.case, people = d.assignees || [];
  const name = (id) => (people.find((u) => u.user_id === id) || { display_name: id }).display_name;
  const assign = async (user_id) => { await attempt(() => api(`/v1/cases/${encodeURIComponent(c.case_id)}/assign`, { method: "POST", body: { user_id, version: c.version } }), user_id ? `Assigned to ${name(user_id)}.` : "Unassigned."); reload(); };
  return h("div", { class: "small", }, h("div", { text: c.owner ? `Assigned to ${name(c.owner)}` : "Not assigned" }),
    d.can_assign ? h("div", { class: "row" },
      c.owner !== S.me.user_id && people.some((u) => u.user_id === S.me.user_id) ? h("button", { class: "link", type: "button", text: "Assign to me", onclick: () => assign(S.me.user_id) }) : null,
      people.length ? h("button", { class: "link", type: "button", text: "Assign to someone", onclick: async () => {
        const v = await ask("Assign case", [{ name: "user_id", label: "Person", type: "select", required: true, value: c.owner, options: people.map((u) => [u.user_id, u.display_name]) }],
          { submit: "Assign", intro: "Only people who can do the current step are listed." }); if (v) assign(v.user_id);
      } }) : null,
      c.owner ? h("button", { class: "link", type: "button", text: "Unassign", onclick: () => assign(null) }) : null) : null);
}
function stamps(approvals) {
  const list = approvals || [];
  if (!list.length) return h("p", { class: "muted small", text: "No one has signed off yet." });
  return h("div", { class: "stamps" }, list.map((a) => {
    const kind = /approv|releas|accept/.test(a.decision) ? "approve" : /reject|refus/.test(a.decision) ? "reject" : "other";
    return h("div", { class: `stamp ${kind}${a.revoked_at ? " revoked" : ""}`, title: a.reason || "" },
      human(a.decision), h("small", { text: `${human(a.kind)} by ${a.actor}` }), h("small", { text: fmtDate(a.ts) }),
      a.revoked_at ? h("small", { text: `Revoked: ${a.revoked_reason || ""}` }) : null);
  }));
}

const PERMISSION_WHO = { "case.work": "AP clerks and managers", "ticket.work": "department staff, clerks and managers", "audit.decide": "auditors",
  "payment.release": "payments staff", "finding.waive": "managers", "case.reopen": "managers", "po.approve": "managers", "ticket.close": "managers" };
/* the server's reason (separation of duties, open findings, stale checks); plain role gaps read better as "Only managers..." */
function whyBlocked(a) {
  const r = a.blocked_reason;
  if (r && !/^Needs permission/.test(r)) return r;
  return `Only ${PERMISSION_WHO[a.permission] || human(a.permission)} can do this.`;
}
function actionBar(d, reload) {
  const acts = d.actions || [];
  if (!acts.length) return h("p", { class: "muted small", text: "No actions in this state." });
  const mine = acts.filter((a) => a.permitted), others = acts.filter((a) => !a.permitted);
  // steps the user cannot take are summarised once per reason, not shown as dead buttons
  const why = new Map();
  for (const a of others) { const r = whyBlocked(a); why.set(r, [...(why.get(r) || []), a.label || human(a.action)]); }
  return h("div", {},
    mine.length ? h("div", { class: "actions" }, mine.map((a) => {
      const decisive = /approve|release|reject|confirm/.test(a.action), signs = /approve|release/.test(a.action);
      const btn = h("button", { type: "button", class: "btn" + (/reject/.test(a.action) ? " danger" : decisive ? " go" : " quiet"), text: a.label || human(a.action),
        onclick: () => runAction(d, a, reload) });
      return h("div", { class: "act" }, btn, signs ? h("span", { class: "act-off", text: `Signed as ${S.me.display_name}` }) : null);
    })) : null,
    [...why].map(([r, labels]) => h("p", { class: "blocked" }, h("b", { text: labels.join(", ") }), " — ", r)));
}
async function runAction(d, a, reload, preset = {}) {
  const c = d.case;
  const fields = [];
  let data = {};
  if (a.action === "correct" && !preset.field) {
    const opts = Object.keys(d.effective_fields || (d.form && Object.fromEntries((d.form.fields || []).map((f) => [f.key, 1]))) || {});
    fields.push(opts.length ? { name: "field", label: "Field", type: "select", options: opts.map((o) => [o, human(o)]), required: true }
      : { name: "field", label: "Field name", required: true });
    fields.push({ name: "value", label: "Correct value", required: true, hint: "Exactly as it should read. Dates as YYYY-MM-DD, amounts like 1234.50." });
  }
  if (a.action === "waive" && !preset.code) {
    const open = ((d.checks || {}).findings || []).filter((f) => !f.waived);
    fields.push({ name: "code", label: "Finding to waive", type: "select", required: true, options: open.map((f) => [f.code, `${f.code}: ${f.message || ""}`.slice(0, 90)]) });
  }
  if (a.action === "reclassify") {
    const wf = await workflows();
    fields.push({ name: "class", label: "What is this document?", type: "select", required: true, options: Object.entries(wf.workflows).map(([k, w]) => [k, w.title]) });
  }
  const needsReason = a.needs_reason || a.reason_required;
  if (needsReason) fields.push({ name: "reason", label: "Reason (kept in the case history)", type: "textarea", required: true, value: preset.reason });
  let reason = preset.reason;
  if (fields.length) {
    const v = await ask(a.label || human(a.action), fields, { submit: a.label || human(a.action),
      intro: /approve|release/.test(a.action) ? "This is your sign-off. It is recorded with your name." : null });
    if (!v) return;
    reason = v.reason;
    for (const k of ["field", "value", "code", "class"]) if (v[k] !== undefined) data[k] = v[k];
  } else if (/approve|release|reject/.test(a.action)) {
    const v = await ask(a.label || human(a.action), [], { submit: a.label || human(a.action), intro: `Confirm: ${a.label || human(a.action)} for ${c.case_id}. This is recorded with your name.` });
    if (!v) return;
  }
  data = { ...data, ...Object.fromEntries(Object.entries(preset).filter(([k]) => k !== "reason")) };
  try {
    const out = await api(`/v1/cases/${encodeURIComponent(c.case_id)}/actions`, { method: "POST", body: { action: a.action, reason: reason || null, version: c.version, data } });
    toast(`${a.label || human(a.action)}: done. Now ${human(out.state)}.`);
    if (/^audit_/.test(a.action)) {
      loadCounts();
      const next = await nextToAudit(c.case_id);
      location.hash = next ? `#/cases/${encodeURIComponent(next)}` : "#/audit";
      return;
    }
  } catch (e) {
    if (e.status === 409 || e.code === "CONFLICT") toast(`${e.message} The case was reloaded; check it and try again.`, true);
    else if (e.status !== 401) toast(e.message, true);
  }
  reload();
}

function tabbed(tabs, key) {
  const list = h("div", { class: "tabs", role: "tablist", "aria-label": "Case sections" });
  const panel = h("div", { class: "panel", role: "tabpanel", tabindex: "0" });
  const btns = tabs.map(([id, label], i) => h("button", { type: "button", role: "tab", id: `tab-${key}-${id}`, "aria-controls": `panel-${key}`,
    "aria-selected": "false", tabindex: "-1", text: label, onclick: () => select(i) }));
  panel.id = `panel-${key}`;
  function select(i, focus) {
    btns.forEach((b, j) => { b.setAttribute("aria-selected", String(i === j)); b.tabIndex = i === j ? 0 : -1; });
    panel.setAttribute("aria-labelledby", btns[i].id);
    clear(panel).append(tabs[i][2]());
    sessionStorage.setItem(`tab-${key}`, tabs[i][0]);
    if (focus) btns[i].focus();
  }
  list.addEventListener("keydown", (e) => {
    const i = btns.indexOf(document.activeElement);
    if (i < 0) return;
    const n = e.key === "ArrowRight" ? (i + 1) % btns.length : e.key === "ArrowLeft" ? (i - 1 + btns.length) % btns.length
      : e.key === "Home" ? 0 : e.key === "End" ? btns.length - 1 : -1;
    if (n >= 0) { e.preventDefault(); select(n, true); }
  });
  add(list, btns);
  const wrap = h("div", {}, list, panel);
  wrap.selectTab = (id) => { const i = tabs.findIndex((t) => t[0] === id); if (i >= 0) select(i, true); };
  const saved = tabs.findIndex((t) => t[0] === sessionStorage.getItem(`tab-${key}`));
  select(saved >= 0 ? saved : 0);
  S.tabs = wrap;
  return wrap;
}

// ---------- evidence ----------
function provEntries(d) {
  const prov = ((d.extraction || {}).provenance) || {};
  const low = new Set(((d.extraction || {}).low_confidence) || []);
  return Object.entries(prov).map(([field, p]) => ({ field, ...(p || {}), conf: p && (p.confidence ?? p.conf), low: low.has(field) || (p && (p.confidence ?? p.conf) != null && Number(p.confidence ?? p.conf) < 0.8) }));
}
function evidenceTab(d) {
  const doc = d.document;
  if (!doc) return h("div", { class: "empty", text: "No source document on this case." });
  const entries = provEntries(d);
  const viewer = h("div", { class: "viewer", "aria-label": "Original document" }, h("p", { class: "muted small", text: "Loading the original file..." }));
  const side = h("div", {});
  const fields = d.effective_fields || ((d.extraction || {}).fields) || {};
  side.append(h("dl", { class: "kv small" }, [["File", doc.filename], ["Type", doc.doc_type ? `${human(doc.doc_type)} (${doc.doc_type_confidence ?? "?"})` : doc.mime],
    ["Pages", doc.page_count], ["Received", fmtDate(doc.received_at)], ["Source", doc.source]].map(([k, v]) => [h("dt", { text: k }), h("dd", {}, val(v))])));
  const fl = h("ul", { class: "fieldlist" });
  const keys = [...new Set([...Object.keys(fields), ...entries.map((e) => e.field)])].filter((k) => !/^(text|line_items)$/.test(k));
  if (keys.length) side.append(h("h3", { text: "Extracted fields" }),
    h("p", { class: "small muted", text: "Read by the system from the document. Dashed amber boxes are low confidence: check them against the page." }));
  for (const k of keys) {
    const p = entries.find((e) => e.field === k);
    add(fl, [h("li", { "data-field": k }, h("div", { class: "spread" }, h("b", { text: human(k) }),
      p ? h("button", { class: "link small", type: "button", text: p.page ? `page ${p.page}` : "show", onclick: () => focusField(viewer, k, fl) }) : h("span", { class: "small muted", text: "no location" })),
      h("div", {}, val(fields[k])),
      p && p.conf != null ? h("div", { class: "small " + (p.low ? "err" : "muted"), text: `Confidence ${p.conf}${p.low ? ", low: check it" : ""}` }) : null)]);
  }
  side.append(fl);
  if ((d.extraction || {}).missing_fields && d.extraction.missing_fields.length)
    side.append(h("p", { class: "small err", text: `Not found in the document: ${d.extraction.missing_fields.join(", ")}` }));
  side.append(h("p", {}, h("button", { class: "link", type: "button", text: "Download the original", onclick: () => download(`/v1/documents/${encodeURIComponent(doc.document_id)}/file`, doc.filename) })));
  loadViewer(viewer, doc, entries, fl, d.segments);
  return h("div", { class: "evidence" }, viewer, side);
}
async function loadViewer(viewer, doc, entries, fl, seg) {
  const items = (seg && seg.items) || [];
  const mime = doc.mime || "";
  const fileUrl = `/v1/documents/${encodeURIComponent(doc.document_id)}/file`;
  clear(viewer);
  const pageEls = {};
  const box = (pageEl, bbox, cls, label, attrs) => {
    const [x0, y0, x1, y1] = bbox.map(Number);
    const b = h("button", { type: "button", class: cls, ...attrs }, label ? h("span", { text: label }) : null);
    Object.assign(b.style, { left: `${x0 * 100}%`, top: `${y0 * 100}%`, width: `${Math.max(0.01, x1 - x0) * 100}%`, height: `${Math.max(0.008, y1 - y0) * 100}%` });
    pageEl.append(b);
    return b;
  };
  const fieldBoxes = (page, pageEl) => entries.filter((e) => Array.isArray(e.bbox) && (Number(e.page) || 1) === page).forEach((e) =>
    box(pageEl, e.bbox, "hl" + (e.low ? " low" : ""), human(e.field), { "data-field": e.field, "aria-label": `${human(e.field)} on page ${page}`, onclick: () => focusField(viewer, e.field, fl) }));
  const page = (n, src, alt) => {
    const pg = h("div", { class: "page" }, h("img", { src, alt }), h("span", { class: "pn", text: `Page ${n}` }));
    fieldBoxes(n, pg); pageEls[n] = pg; return pg;
  };
  if (mime === "application/pdf") {
    viewer.append(h("p", { class: "small" }, "Pages as read by the system, with each field outlined. ",
      h("button", { class: "link", type: "button", text: "Open the original PDF", onclick: async () => {
        try { window.open(URL.createObjectURL(await apiBlob(fileUrl)), "_blank", "noopener"); } catch (e) { toast(e.message, true); }
      } })));
    const n = Math.min(Number(doc.page_count) || 1, 30);
    for (let i = 1; i <= n; i++) {
      const pg = page(i, "", `Page ${i} of ${doc.filename}`);
      viewer.append(pg);
      apiBlob(`/v1/documents/${encodeURIComponent(doc.document_id)}/pages/${i}.png`)
        .then((b) => { pg.querySelector("img").src = URL.createObjectURL(b); })
        .catch((e) => pg.replaceChildren(h("p", { class: "err", text: `Page ${i} could not be shown: ${e.message}` })));
    }
    if ((Number(doc.page_count) || 1) > n) viewer.append(h("p", { class: "small muted", text: `Showing the first ${n} pages. Open the original PDF for the rest.` }));
  } else if (mime.startsWith("image/") && !/tiff/.test(mime)) {
    let blob;
    try { blob = await apiBlob(fileUrl); } catch (e) { viewer.append(h("p", { class: "err", text: `Could not load the original: ${e.message}` })); return; }
    viewer.append(page(1, URL.createObjectURL(blob), `Original document ${doc.filename}`));
  } else if (mime.startsWith("audio/")) {
    try { viewer.append(h("audio", { controls: true, src: URL.createObjectURL(await apiBlob(fileUrl)), "aria-label": `Recording ${doc.filename}` })); }
    catch (e) { viewer.append(h("p", { class: "err", text: `Could not load the recording: ${e.message}` })); }
  } else if (/tiff/.test(mime)) {
    viewer.append(h("p", { class: "muted", text: "This browser cannot show TIFF images. Download the original to view it; the text read from it is below." }));
  } else if (!items.length && /^text\//.test(mime)) {
    // no segments recorded: fall back to the raw file, line by line
    try {
      const lines = (await (await apiBlob(fileUrl)).text()).split(/\r?\n/).slice(0, 2000);
      viewer.append(h("ol", { class: "segs" }, lines.map((l, i) => h("li", {}, h("div", { class: "loc", text: `Line ${i + 1}` }), h("div", { text: l })))));
    } catch (e) { viewer.append(h("p", { class: "err", text: e.message })); }
  }
  if (!items.length) return;
  // text the system read, each with where it came from (page, Sheet!B2, CSV row, audio time)
  viewer.append(h("h3", { text: "Text read from the document" }),
    h("p", { class: "small muted", text: Object.keys(pageEls).length ? "Select a line to outline it on the page." : "Each line shows where in the file it came from." }));
  let mark = null;
  viewer.append(h("ol", { class: "segs" }, items.map((g) => {
    const where = g.loc || (g.page ? `Page ${g.page}` : "");
    const pageEl = pageEls[Number(g.page) || 1];
    const canShow = pageEl && Array.isArray(g.bbox) && g.bbox.length === 4;
    return h("li", {}, h("div", { class: "loc" }, where, g.conf != null && Number(g.conf) < 0.8 ? h("span", { class: "badge b-warn", text: `Low confidence ${g.conf}` }) : null),
      canShow ? h("button", { class: "link", type: "button", text: g.text, onclick: () => {
        if (mark) mark.remove();
        mark = box(pageEl, g.bbox, "hl on", "", { "aria-label": "Selected text", tabindex: "-1" });
        mark.scrollIntoView({ block: "center", behavior: "smooth" });
      } }) : h("div", { text: g.text }));
  })), seg.truncated ? h("p", { class: "small muted", text: "Only the first part of the text is shown." }) : "");
}
function focusField(viewer, field, fl) {
  for (const el of document.querySelectorAll(".hl.on, .fieldlist li.on")) el.classList.remove("on");
  const boxes = viewer.querySelectorAll(`[data-field="${CSS.escape(field)}"]`);
  boxes.forEach((b) => b.classList.add("on"));
  const li = fl.querySelector(`[data-field="${CSS.escape(field)}"]`);
  if (li) li.classList.add("on");
  const box = viewer.querySelector(`.hl[data-field="${CSS.escape(field)}"]`);
  if (box) box.scrollIntoView({ block: "center", behavior: "smooth" });
}

function srcText(src) {
  if (!src) return "No source: not found in the document.";
  if (typeof src !== "object") return `From ${src}.`;
  return `From ${[src.filename, src.page && `page ${src.page}`, src.loc && (typeof src.loc === "object" ? Object.entries(src.loc).map(([k, v]) => `${k} ${v}`).join(", ") : src.loc)].filter(Boolean).join(", ")}.`;
}
/* search snippets mark hits with <b>; build them as elements, never as HTML */
function marked(text) {
  return String(text || "").split(/(<b>.*?<\/b>)/g).map((part) => {
    const m = /^<b>(.*)<\/b>$/.exec(part);
    return m ? h("b", { text: m[1] }) : part.replace(/<[^>]*>/g, "");
  });
}

// ---------- form review ----------
function formTab(d, reload) {
  const f = d.form;
  if (!f) return h("div", { class: "empty", text: "This case has no form to review." });
  const correct = (d.actions || []).find((a) => a.action === "correct");
  const fields = Array.isArray(f.fields) ? f.fields : Object.entries(f.fields || {}).map(([key, v]) => ({ key, ...(typeof v === "object" ? v : { value: v }) }));
  const unc = fields.filter((x) => x.uncertain).length;
  const wrap = h("div", {}, h("p", {}, `Status: ${human(f.status || "")}. `,
    unc ? h("b", { text: `${unc} uncertain field${unc > 1 ? "s" : ""}, highlighted in amber. Check them against the evidence.` }) : "No uncertain fields."),
    correct && !correct.permitted ? h("p", { class: "small muted", text: whyBlocked(correct) }) : null);
  add(wrap, [h("div", { class: "form-grid" }, fields.map((x) => h("div", { class: "ff" + (x.uncertain ? " uncertain" : "") },
    h("div", { class: "small muted" }, x.label || human(x.key), x.required ? " (required)" : "", x.uncertain ? h("span", { class: "badge b-warn", text: "Uncertain" }) : null),
    h("div", { class: "v" }, val(x.value)),
    h("div", { class: "src" }, srcText(x.source), x.confidence != null ? ` Confidence ${x.confidence}.` : "", x.corrected ? " Corrected by a person." : "",
      x.source && typeof x.source === "object" ? [" ", h("button", { class: "link", type: "button", text: "Show in document", onclick: () => { if (S.tabs) S.tabs.selectTab("evidence"); } })] : null),
    correct && correct.permitted ? h("button", { class: "link small", type: "button", text: "Correct", onclick: async () => {
      const v = await ask(`Correct ${x.label || human(x.key)}`, [{ name: "value", label: "Correct value", required: true, value: x.value == null ? "" : String(x.value) },
        { name: "reason", label: "Reason", type: "textarea", required: true }], { submit: "Save correction" });
      if (v) runAction(d, { ...correct, needs_reason: false }, reload, { field: x.key, value: v.value, reason: v.reason });
    } }) : null)))]);
  if (f.version != null) wrap.append(h("p", { class: "small muted", text: `Form version ${f.version}, ${fmtDate(f.created_at || f.updated_at)}` }));
  if ((d.corrections || []).length) wrap.append(h("h3", { text: "Corrections made by people" }),
    table(d.corrections, [["field", "Field"], ["old_value", "Was"], ["new_value", "Now"], ["actor", "By"], ["reason", "Reason"], ["ts", "When"]]));
  return wrap;
}

// ---------- checks ----------
function sourceLinks(sources) {
  if (!sources || !sources.length) return h("span", { class: "muted", text: "no source cited" });
  return sources.map((s, i) => [i ? "; " : "", s.document_id || s.case_id ? null : "",
    h("button", { class: "link", type: "button", text: `${s.filename || s.kind || "source"}${s.page ? ", page " + s.page : ""}${s.row ? ", row " + s.row : ""}`,
      onclick: () => { if (S.tabs) S.tabs.selectTab("evidence"); } })]);
}
function checksTab(d, reload) {
  const chk = d.checks;
  if (!chk) return h("div", { class: "empty", text: "Checks have not run yet." });
  const waive = (d.actions || []).find((a) => a.action === "waive");
  const wrap = h("div", {});
  const risk = chk.risk && typeof chk.risk === "object" ? chk.risk : null;
  add(wrap, [h("p", {}, "System recommendation: ", recBadge(chk.recommendation) || "none"),
    risk ? h("p", {}, h("b", { text: `Authenticity risk: ${human(risk.level || "unknown")}. ` }), (risk.flags || []).length ? `Flags: ${risk.flags.map(human).join(", ")}. ` : "", h("span", { class: "muted small", text: risk.note || "" })) : null]);
  const findings = chk.findings || [];
  if (!findings.length) wrap.append(h("p", { class: "muted", text: "No findings." }));
  for (const f of findings) {
    add(wrap, [h("div", { class: `finding sev-${f.severity}${f.waived ? " waived" : ""}` },
      h("div", { class: "spread" }, h("b", { text: f.message || f.code }),
        h("span", {}, h("span", { class: "badge " + (/hard|error|high|critical/.test(f.severity) ? "b-bad" : "b-warn"), text: human(f.severity) }), " ",
          f.waived ? h("span", { class: "badge b-plain", text: "Waived" }) : null)),
      h("div", { class: "small muted mono", text: f.code }),
      h("div", { class: "why" }, "Why: ", sourceLinks(f.sources)),
      f.evidence || f.detail ? h("details", { class: "small" }, h("summary", { text: "Evidence the check used" }), kv(f.evidence || f.detail)) : null,
      !f.waived && waive ? (waive.permitted ? h("button", { class: "link small", type: "button", text: "Waive this finding", onclick: () => runAction(d, waive, reload, { code: f.code }) })
        : h("div", { class: "act-off", text: whyBlocked(waive) })) : null)]);
  }
  const list = (title, xs) => xs && xs.length ? [h("h3", { text: title }), h("ul", {}, xs.map((x) => h("li", {}, typeof x === "object" ? val(x) : human(x))))] : null;
  add(wrap, [list("Checks performed", chk.checks_performed || chk.performed), list("Checks not performed", chk.checks_not_performed || chk.not_performed)]);
  if ((d.waivers || []).length) wrap.append(h("h3", { text: "Waivers (human decisions)" }), table(d.waivers));
  const rest = Object.fromEntries(Object.entries(chk).filter(([k]) => !["findings", "performed", "not_performed", "checks_performed", "checks_not_performed", "recommendation", "risk", "tenant_id"].includes(k)));
  wrap.append(h("details", {}, h("summary", { text: "Check run details" }), kv(rest)));
  return wrap;
}

// ---------- history ----------
function historyTab(d) {
  const t = d.timeline || [];
  if (!t.length) return h("div", { class: "empty", text: "No history yet." });
  return h("ol", { class: "timeline" }, t.map((e) => h("li", { class: `k-${e.actor_kind || "human"}` },
    h("div", {}, h("b", { text: human(e.action) }), e.from_state || e.to_state ? ` ${human(e.from_state || "")} to ${human(e.to_state || "")}` : ""),
    h("div", { class: "small muted", text: `${fmtDate(e.ts)}, ${e.actor}${e.actor_kind && e.actor_kind !== "human" ? ` (${e.actor_kind}, automatic)` : " (person)"}` }),
    e.reason ? h("div", { class: "small", text: `Reason: ${e.reason}` }) : null)));
}

// ---------- approvals and payment ----------
function approvalsTab(d) {
  return h("div", {},
    h("h3", { text: "Sign-offs" }), table(d.approvals, [["kind", "Kind"], ["decision", "Decision"], ["actor", "Signed by"], ["reason", "Reason"], ["ts", "When"], ["revoked_at", "Revoked"], ["revoked_reason", "Why revoked"]], { empty: "No sign-offs yet." }),
    h("h3", { text: "Payment" }), h("p", { class: "small muted", text: "Payments are released by a person in the payment system. This system records the decision; it never moves money." }),
    table(d.payments, null, { empty: "No payment queued." }),
    h("h3", { text: "Waivers" }), table(d.waivers, null, { empty: "No findings waived." }));
}

// ---------- agent ----------
function agentTab(d) {
  const runs = d.agent_runs || [];
  const wrap = h("div", {}, h("p", { class: "slip small", text: "The agent prepares evidence and a pre-audit note. It cannot approve, reject or release anything; people do." }));
  if (!runs.length) return add(wrap, [h("div", { class: "empty", text: "No agent runs on this case." })]);
  for (const r of runs) {
    wrap.append(h("h3", { text: `${human(r.agent)}: ${human(r.status)}` }),
      h("p", { class: "small muted", text: `${fmtDate(r.started_at)} to ${fmtDate(r.finished_at)}. Provider ${r.provider || "none"}. Tokens ${r.tokens_in ?? 0} in, ${r.tokens_out ?? 0} out. Cost ${r.cost_usd ?? "0"} USD.` }));
    const steps = Array.isArray(r.steps) ? r.steps : r.steps ? [r.steps] : [];
    add(wrap, [steps.length ? h("ol", {}, steps.map((s) => h("li", {}, typeof s === "object"
      ? [h("b", { text: human(s.name || s.tool || s.step || "step") }), " ",
        s.ok === false ? h("span", { class: "badge b-bad", text: "Failed" }) : s.ok ? h("span", { class: "badge b-ok", text: "Done" }) : null,
        s.ms != null ? h("span", { class: "small muted", text: ` ${s.ms} ms` }) : null,
        s.error ? h("div", { class: "small err", text: s.error }) : null,
        Array.isArray(s.output) && s.output.every((x) => typeof x === "string") ? h("ul", {}, s.output.map((x) => h("li", { text: x })))
          : s.output != null ? h("details", {}, h("summary", { class: "small", text: "What it gathered" }), h("pre", { text: JSON.stringify(s.output, null, 2) })) : null]
      : String(s))))
      : h("p", { class: "muted", text: "No steps recorded." })]);
  }
  return wrap;
}

// ---------- tasks ----------
async function viewTasks(_, params) {
  const wf = await workflows();
  const p = Object.fromEntries(params);
  const dept = p.department ?? (S.me.department || "");
  const data = await api("/v1/tasks?" + qs({ department: dept, status: p.status || "open", mine: p.mine }));
  const form = h("form", { class: "filters" },
    sel("t-dept", "Department", [["", "All"], ...Object.entries(wf.departments || {}).map(([k, v]) => [k, typeof v === "string" ? v : human(k)])], dept),
    sel("t-status", "Status", [["open", "Open"], ["done", "Done"], ["cancelled", "Cancelled"]], p.status || "open"),
    h("label", { class: "inline" }, h("input", { type: "checkbox", name: "mine", checked: p.mine === "true" }), "Mine only"),
    h("button", { class: "btn", type: "submit", text: "Filter" }));
  form.addEventListener("submit", (e) => { e.preventDefault(); const f = e.target; location.hash = "#/tasks?" + qs({ department: f["t-dept"].value, status: f["t-status"].value, mine: f.mine.checked ? "true" : "" }); });
  return h("div", {}, head("Tasks"), form, table(data.items, [["case_id", "Case"], ["title", "Task"], ["kind", "Kind"], ["department", "Department"], ["priority", "Priority"], ["due_at", "Due"], ["state", "Case state"], ["assignee", "Assignee"]], { empty: "No tasks. Nothing is waiting on this department." }));
}

// ---------- payments ----------
async function viewPayments(_, params) {
  const status = params.get("status") || "queued";
  const data = await api("/v1/payments?status=" + status);
  const tabs = h("nav", { class: "seg", "aria-label": "Payment status" }, ["queued", "released", "rejected", "cancelled"].map((s) =>
    h("a", { href: `#/payments?status=${s}`, "aria-current": s === status ? "page" : null, text: human(s) })));
  const reload = () => route();
  const act = (r, action, label) => async () => {
    const d = { case: { case_id: r.case_id, version: r.version } };
    await runAction(d, { action, label, needs_reason: action === "reject_payment" }, reload);
  };
  const cols = [["case_id", "Case"], ["title", "Title"], ["amount", "Amount"], ["due_date", "Due"], ["queued_at", "Queued"], ["status", "Status"]];
  if (status === "queued" && can("payment.release")) cols.push(["_", "Decision", (r) => h("div", { class: "row" },
    h("button", { class: "btn go", type: "button", text: "Release", onclick: act(r, "release_payment", "Release payment") }),
    h("button", { class: "btn danger", type: "button", text: "Reject", onclick: act(r, "reject_payment", "Reject payment") }))]);
  return h("div", {}, head("Payments"), h("p", { class: "sub", text: data.note || "" }),
    h("div", { class: "toolbar" }, tabs, h("span", { class: "total" }, `Total ${status}: `, h("b", { text: String(data.total ?? "") }))),
    table(data.items, cols, { empty: `No ${status} payments.` }));
}

// ---------- notifications ----------
async function viewNotifications() {
  const data = await api("/v1/notifications?unread_only=false");
  const unread = data.items.filter((n) => !n.read_at).map((n) => n.id);
  return h("div", {}, head("Notifications", unread.length ? h("button", { class: "btn quiet", type: "button", text: "Mark all read", onclick: async () => { await markRead(unread); route(); } }) : null,
      h("button", { class: "btn quiet", type: "button", disabled: true, title: "Get these by email or Slack" }, "Email and Slack alerts", chip())),
    table(data.items, [["message", "Message"], ["case_id", "Case"], ["ts", "When"], ["read_at", "Read", (r) => r.read_at ? fmtDate(r.read_at) : h("span", { class: "badge b-sys", text: "Unread" })]], { empty: "No notifications." }));
}

// ---------- search ----------
async function viewSearch(_, params) {
  const q = params.get("q") || "";
  $("#search-q").value = q;
  if (q.length < 2) return h("div", {}, head("Search"), h("p", { class: "muted", text: "Type at least two characters in the search box." }));
  const [docs, cs] = await Promise.all([api("/v1/search?" + qs({ q, k: 20 })).catch((e) => ({ error: e.message })),
    api("/v1/cases?" + qs({ q, limit: 20 })).catch(() => ({ items: [] }))]);
  const hits = docs.results || docs.items || docs.passages || docs.hits || [];
  return h("div", {}, head(`Search: ${q}`),
    h("h2", { text: "Cases" }), table(cs.items, [["case_id", "Case"], ["title", "Title"], ["state", "State"], ["amount", "Amount"]], { empty: "No matching cases." }),
    h("h2", { text: "Document passages" }), docs.error ? h("p", { class: "err", text: docs.error })
      : hits.length ? h("ol", { class: "segs" }, hits.map((r) => h("li", {},
        h("div", { class: "loc" }, r.case_id ? [CASE_LINK(r.case_id), " "] : null, `${r.filename || r.document_id || ""}${r.page ? ", page " + r.page : ""}${r.doc_type ? ` (${human(r.doc_type)})` : ""}`,
          r.supplier_id ? [", supplier ", h("a", { href: `#/crm/${encodeURIComponent(r.supplier_id)}`, text: r.supplier_id })] : null),
        h("div", {}, marked(r.text || r.snippet || r.passage || "")))))
        : h("div", { class: "empty", text: "No document passages match." }));
}

// ---------- reports ----------
async function viewReports(_, params) {
  const kind = params.get("kind") || "cases";
  const kinds = ["cases", "exceptions", "payments", "approvals", "ageing"];
  const data = await api(`/v1/reports/${kind}`);
  return h("div", {}, head("Reports",
      h("button", { class: "btn quiet", type: "button", text: `Download ${kind}.xlsx`, onclick: () => download(`/v1/reports/${kind}?format=xlsx`, `${kind}.xlsx`) }),
      h("button", { class: "btn quiet", type: "button", disabled: true, title: "Email this report on a schedule" }, "Schedule by email", chip()),
      can("audit") ? h("button", { class: "btn quiet", type: "button", text: "Export audit trail (JSON)", onclick: auditExport }) : null),
    h("div", { class: "toolbar" }, h("nav", { class: "seg", "aria-label": "Report" }, kinds.map((k) => h("a", { href: `#/reports?kind=${k}`, "aria-current": k === kind ? "page" : null, text: human(k) })))),
    table(data.rows, null, { empty: "No rows in this report." }));
}
async function auditExport() {
  const out = await attempt(() => api("/v1/audit/export"));
  if (!out) return;
  saveBlob(new Blob([JSON.stringify(out, null, 2)], { type: "application/json" }), `audit-${S.me.tenant_id}-${new Date().toISOString().slice(0, 10)}.json`);
  const v = out.verification || out.verify || out.chains;
  const broken = Object.values(v || {}).some((x) => !x.ok);
  toast(`Audit trail exported. ${broken ? "Warning: the history check found altered or missing entries. See \"verification\" in the file." : "The history is intact."}`
    + (out.truncated ? " Only the newest entries are in the file; older ones were left out." : ""), broken || out.truncated);
}

// ---------- workflows ----------
async function viewWorkflows() {
  const wf = await workflows();
  const root = h("div", {}, head("How work flows", can("admin") ? h("a", { class: "btn quiet", href: "#/soon/rules" }, "Edit rules", chip()) : null), h("p", { class: "muted", text: "Each kind of document follows these states. Actions marked automatic are taken by the system; everything else is a person's decision, and sign-offs always need a person." }));
  for (const [name, w] of Object.entries(wf.workflows)) {
    const term = new Set(w.terminal || []);
    add(root, [h("section", { class: "wf", "aria-labelledby": `wf-${name}` },
      h("h2", { id: `wf-${name}`, text: w.title }),
      h("p", { class: "small muted", text: `${typeof w.department === "string" ? human(w.department) : ""}${w.sla_hours ? `. Target time ${w.sla_hours} hours` : ""}${w.required_checks && w.required_checks.length ? `. Required checks: ${w.required_checks.join(", ")}` : ""}` }),
      h("ol", { class: "states" }, Object.entries(w.states).map(([s, meaning]) => h("li", { class: term.has(s) ? "term" : null }, h("b", { text: s }), meaning, term.has(s) ? h("span", { class: "sr-only", text: " (final state)" }) : null))),
      h("details", {}, h("summary", { text: "Transitions" }), table(w.transitions, [["action", "Action", (t) => t.label || human(t.action)],
        ["from", "From", (t) => t.from.join(", ")], ["to", "To"], ["by", "Who", (t) => t.by === "system" ? h("span", { class: "badge b-sys", text: "Automatic" }) : (PERMISSION_WHO[t.by] || t.by)],
        ["reason", "Reason needed", (t) => t.reason ? "Yes" : "No"], ["guards", "Conditions", (t) => (t.guards || []).map(human).join(", ")]])),
      w.exit_conditions ? h("details", {}, h("summary", { text: "When a case is done" }), typeof w.exit_conditions === "object" ? kv(w.exit_conditions) : h("p", { text: String(w.exit_conditions) })) : null)]);
  }
  return root;
}

// ---------- upload ----------
const ACCEPT = ".pdf,.png,.jpg,.jpeg,.tif,.tiff,.webp,.csv,.txt,.xlsx,.wav,.mp3,.ogg,.flac,.m4a";
function viewUpload() {
  const list = h("ul", { class: "uplist", "aria-live": "polite" });
  const input = h("input", { type: "file", id: "up-file", multiple: true, accept: ACCEPT, class: "sr-only" });
  const zone = h("div", { class: "drop" }, h("p", {}, h("b", { text: "Drop files here" }), " or ",
    h("label", { for: "up-file", class: "link inline", tabindex: "0", text: "choose files", onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } } })),
    h("p", { class: "small muted", text: "PDF, PNG, JPEG, TIFF, WebP, CSV, text, Excel (.xlsx) and audio (WAV, MP3, OGG, FLAC, M4A). Each file becomes a case." }), input);
  const send = async (files) => {
    for (const f of files) {
      const li = h("li", {}, h("b", { text: f.name }), h("span", { class: "muted", text: " uploading..." }));
      list.prepend(li);
      const fd = new FormData(); fd.append("file", f);
      try {
        const out = await api("/v1/documents", { method: "POST", form: fd });
        add(clear(li), [h("b", { text: f.name }), ` ${human(out.status)}. `,
          out.case_id ? h("span", {}, "Case ", CASE_LINK(out.case_id)) : out.document_id ? h("span", { class: "muted", text: `Document ${out.document_id}` }) : null,
          out.doc_type ? h("span", { class: "muted", text: ` (${human(out.doc_type)})` }) : null]);
      } catch (e) {
        clear(li).append(h("b", { text: f.name }), " ", h("span", { class: "badge b-bad", text: "Refused" }), " ", h("span", { class: "err", text: e.message }));
      }
    }
  };
  input.addEventListener("change", () => { send([...input.files]); input.value = ""; });
  zone.addEventListener("dragover", (e) => { e.preventDefault(); zone.classList.add("over"); });
  zone.addEventListener("dragleave", () => zone.classList.remove("over"));
  zone.addEventListener("drop", (e) => { e.preventDefault(); zone.classList.remove("over"); send([...e.dataTransfer.files]); });
  return h("div", {}, head("Add documents"), zone, list);
}

// ---------- suppliers (CRM) ----------
async function viewCrm(parts, params) {
  if (parts[0]) return viewSupplier(parts[0]);
  const q = params.get("q") || "";
  const data = await api("/v1/crm/suppliers?" + qs({ q }));
  const form = h("form", { class: "filters" }, h("div", {}, h("label", { for: "crm-q", text: "Supplier name or id" }), h("input", { id: "crm-q", type: "search", value: q })),
    h("button", { class: "btn", type: "submit", text: "Search" }));
  form.addEventListener("submit", (e) => { e.preventDefault(); location.hash = "#/crm?" + qs({ q: $("#crm-q").value.trim() }); });
  return h("div", {}, head("Suppliers", can("admin") ? h("button", { class: "btn quiet", type: "button", text: "Sync to CRM", onclick: async () => {
      const out = await attempt(() => api("/v1/crm/sync", { method: "POST" }));
      if (out) toast(`Synced to ${out.system}: ${out.sent} sent, ${out.unchanged} unchanged, ${out.failed} failed.`, out.failed > 0);
    } }) : null), await supplierChangesPanel(), h("h2", { text: "All suppliers" }), form,
    table(data.items, [["supplier_id", "Supplier", (r) => h("a", { href: `#/crm/${encodeURIComponent(r.supplier_id)}`, text: r.supplier_id })], ["name", "Name"], ["category", "Category"],
      ["payment_days", "Payment days"], ["po_required", "PO required"], ["bank_account_masked", "Bank account"], ["cases", "Cases"], ["contacts", "Contacts"]], { empty: "No suppliers match." }));
}
/* supplier master changes from imports wait for a second person (manager or admin, not whoever made them) */
function flat(o, pre = "") {
  const out = {};
  for (const [k, v] of Object.entries(o || {})) {
    if (v && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flat(v, pre + k + "."));
    else out[pre + k] = v;
  }
  return out;
}
async function supplierChangesPanel() {
  let data;
  try { data = await api("/v1/supplier-changes"); } catch (e) { return h("p", { class: "err", text: e.message }); }
  const mayDecide = can("admin") || can("finding.waive");
  const decide = (c, approve) => async () => {
    const o = await attempt(() => api(`/v1/supplier-changes/${c.id}/decision`, { method: "POST", body: { approve } }), approve ? "Change approved." : "Change refused.");
    if (o) route();
  };
  const diff = (c) => {
    const b = flat(c.before), a = flat(c.after);
    const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((k) => JSON.stringify(b[k]) !== JSON.stringify(a[k]));
    if (!keys.length) return h("span", { class: "muted", text: "No field changes." });
    return h("ul", { class: "diff" }, keys.map((k) => h("li", {}, h("b", { text: human(k) + ": " }),
      c.new_supplier ? "" : [h("s", { "aria-label": "was" }, b[k] == null ? "empty" : String(b[k])), " to "], h("span", { text: a[k] == null ? "empty" : String(a[k]) }),
      /bank/.test(k) ? [" ", h("span", { class: "badge b-warn", text: "Bank details" })] : null)));
  };
  return h("section", { "aria-labelledby": "sup-ch-h" }, h("h2", { id: "sup-ch-h", text: "Supplier changes waiting for approval" }),
    h("p", { class: "small muted", text: "Imported changes to the supplier master take effect only after a manager or administrator who did not make them approves." }),
    table(data.items, [["ts", "When"], ["supplier_id", "Supplier", (c) => [c.new_supplier ? h("span", { class: "badge b-sys", text: "New" }) : null, " ",
        h("a", { href: `#/crm/${encodeURIComponent(c.supplier_id)}`, text: c.supplier_id })]],
      ["after", "Change", diff], ["actor", "Made by", (c) => `${c.actor}${c.source ? ` (${c.source})` : ""}`],
      ["_", "Decision", (c) => !mayDecide ? h("span", { class: "act-off", text: "Only managers and administrators can approve." })
        : c.actor === S.me.user_id ? h("span", { class: "act-off", text: "You made this change; someone else must approve it." })
        : h("div", { class: "row" }, h("button", { class: "btn go", type: "button", text: "Approve", onclick: decide(c, true) }),
            h("button", { class: "btn danger", type: "button", text: "Refuse", onclick: decide(c, false) }))]], { empty: "No supplier changes waiting." }));
}
async function viewSupplier(id) {
  const d = await api(`/v1/crm/suppliers/${encodeURIComponent(id)}`);
  const sup = d.supplier || {};
  const editContact = async (c) => {
    const v = await ask(c ? `Edit ${c.name}` : "Add a contact", [
      { name: "name", label: "Name", required: true, value: c && c.name }, { name: "title", label: "Job title", value: c && c.title },
      { name: "email", label: "Email", type: "email", value: c && c.email }, { name: "phone", label: "Phone", value: c && c.phone }], { submit: "Save contact" });
    if (!v) return;
    const cid = c ? c.contact_id : `${id}-c-${Date.now().toString(36)}`;
    const out = await attempt(() => api(`/v1/crm/contacts/${encodeURIComponent(cid)}`, { method: "PUT", body: { name: v.name, supplier_id: id, email: v.email || null, phone: v.phone || null, title: v.title || null } }), "Contact saved.");
    if (out) route();
  };
  const canEdit = can("write");
  return h("div", {}, h("p", { class: "small" }, h("a", { href: "#/crm", text: "Suppliers" })), head(sup.name || id),
    h("div", { class: "two" }, h("div", {}, h("h2", { text: "Profile" }), kv(sup, ["name"])),
      h("div", {}, h("div", { class: "spread" }, h("h2", { text: "Contacts" }), canEdit ? h("button", { class: "btn quiet", type: "button", text: "Add contact", onclick: () => editContact(null) }) : null),
        table(d.contacts, [["name", "Name"], ["title", "Title"], ["email", "Email"], ["phone", "Phone"], ["updated_at", "Updated"],
          ...(canEdit ? [["_", "", (c) => h("button", { class: "link", type: "button", text: "Edit", onclick: () => editContact(c) })]] : [])], { empty: "No contacts." }))),
    h("h2", { text: "Cases" }), table(d.cases, [["case_id", "Case"], ["title", "Title"], ["workflow", "Kind"], ["state", "State"], ["amount", "Amount"], ["updated_at", "Updated"]], { empty: "No cases." }),
    h("h2", { text: "Changes" }), table(d.changes, null, { empty: "No recorded changes." }));
}

// ---------- admin ----------
async function viewAdmin(parts) {
  if (!can("admin")) return h("div", {}, head("Administration"), h("p", { text: "Only administrators can open this page." }));
  if (parts[0] === "tools") return viewTools(parts[1]);
  if (parts[0] === "import") return parts[1] ? viewImportBatch(parts[1]) : viewImport();
  if (parts[0] === "sources") return viewSources();
  return viewUsers();
}
async function viewUsers() {
  const [data, wf] = await Promise.all([api("/v1/users"), workflows()]);
  const ROLES = data.roles;  // [id, title] from the server's role list
  const depts = [["", "None"], ...Object.entries(wf.departments || {}).map(([k, v]) => [k, typeof v === "string" ? v : human(k)])];
  const users = data.users || data.items || [];
  const create = async () => {
    const v = await ask("Add a user", [{ name: "user_id", label: "User name", required: true }, { name: "display_name", label: "Full name", required: true },
      { name: "role", label: "Role", type: "select", options: ROLES, required: true }, { name: "department", label: "Department", type: "select", options: depts },
      { name: "password", label: "First password", type: "password", required: true, hint: "They should change it after signing in." }], { submit: "Add user" });
    if (!v) return;
    const out = await attempt(() => api("/v1/users", { method: "POST", body: { ...v, department: v.department || null } }));
    if (out) { toast(out.status === "pending_second_admin" ? out.note : `Added ${v.user_id}.`); route(); }
  };
  const edit = async (u) => {
    const v = await ask(`Edit ${u.display_name || u.user_id}`, [{ name: "role", label: "Role", type: "select", options: ROLES, value: u.role },
      { name: "department", label: "Department", type: "select", options: depts, value: u.department || "" },
      { name: "active", label: "Account", type: "select", options: [["true", "Active"], ["false", "Locked"]], value: String(u.active !== false) },
      { name: "password", label: "New password", type: "password", hint: "Leave blank to keep the current one. Changing role, password or lock signs them out." }], { submit: "Save" });
    if (!v) return;
    const body = { role: v.role, department: v.department || null, active: v.active === "true" };
    if (v.password) body.password = v.password;
    const out = await attempt(() => api(`/v1/users/${encodeURIComponent(u.user_id)}`, { method: "PATCH", body }));
    if (out) { toast(out.status === "pending_second_admin" ? out.note : "Saved."); route(); }
  };
  const reqs = await api("/v1/admin-requests").catch((e) => ({ error: e.message, items: [] }));
  const pending = reqs.items.filter((r) => r.status === "pending");
  const decide = (r, approve) => async () => {
    const o = await attempt(() => api(`/v1/admin-requests/${r.id}/decision`, { method: "POST", body: { approve } }), approve ? "Approved and applied." : "Refused.");
    if (o) route();
  };
  const changeText = (c) => Object.entries(c || {}).map(([k, v]) => k === "password" ? "password reset" : `${human(k)}: ${k === "role" ? (ROLES.find((r) => r[0] === v) || [, v])[1] : human(String(v))}`).join("; ");
  const waiting = h("section", { "aria-labelledby": "adm-req-h" }, h("h2", { id: "adm-req-h", text: "Waiting for a second administrator" }),
    h("p", { class: "small muted", text: "Granting a sign-off role or resetting someone else's password needs a second administrator. You cannot approve your own request, or one about yourself." }),
    reqs.error ? h("p", { class: "err", text: reqs.error }) : table(pending, [["ts", "Requested"], ["kind", "Request", (r) => r.kind === "create_user" ? "Add user" : "Change user"],
      ["target", "User"], ["change", "Change", (r) => changeText(r.change)], ["requested_by", "Asked by"],
      ["_", "Decision", (r) => r.requested_by === S.me.user_id || r.target === S.me.user_id
        ? h("span", { class: "act-off", text: "Another administrator must decide." })
        : h("div", { class: "row" }, h("button", { class: "btn go", type: "button", text: "Approve", onclick: decide(r, true) }),
            h("button", { class: "btn danger", type: "button", text: "Refuse", onclick: decide(r, false) }))]], { empty: "Nothing waiting." }));
  const decided = reqs.items.filter((r) => r.status !== "pending");
  return h("div", {}, head("Users", h("button", { class: "btn", type: "button", text: "Add user", onclick: create })), waiting,
    decided.length ? h("details", {}, h("summary", { text: `Decided requests (${decided.length})` }),
      table(decided, [["ts", "Requested"], ["target", "User"], ["change", "Change", (r) => changeText(r.change)], ["requested_by", "Asked by"], ["status", "Outcome", (r) => human(r.status)], ["decided_by", "Decided by"]])) : "",
    h("h2", { text: "All users" }),
    table(users, [["user_id", "User name"], ["display_name", "Name"], ["role", "Role", (u) => (ROLES.find((r) => r[0] === u.role) || [, u.role])[1]],
      ["department", "Department"], ["active", "Status", (u) => u.active === false ? h("span", { class: "badge b-bad", text: "Locked" }) : h("span", { class: "badge b-ok", text: "Active" })],
      ["last_login", "Last sign-in", (u) => val(u.last_login || u.last_login_at)], ["_", "", (u) => h("button", { class: "link", type: "button", text: "Edit", onclick: () => edit(u) })]]));
}

// ---------- connected tools (wizard) ----------
async function viewTools(editId) {
  const data = await api("/v1/connectors");
  if (editId) return toolWizard(data, editId === "new" ? null : data.connectors.find((c) => c.connector_id === editId));
  const decide = (id, approve) => async () => { const o = await attempt(() => api(`/v1/connector-calls/${id}/decision`, { method: "POST", body: { approve } }), approve ? "Call approved." : "Call refused."); if (o) route(); };
  return h("div", {}, head("Connected tools", h("a", { class: "btn", href: "#/admin/tools/new", text: "Add a tool" })),
    h("p", { class: "muted", text: "Connect your own systems (MCP or HTTP tool servers). Tools only see the case fields you map, and any tool that writes needs a person to approve each call." }),
    table(data.connectors, [["connector_id", "Tool", (c) => h("a", { href: `#/admin/tools/${encodeURIComponent(c.connector_id)}`, text: c.name || c.connector_id })],
      ["kind", "Kind"], ["base_url", "Address"], ["enabled", "Status", (c) => c.enabled ? h("span", { class: "badge b-ok", text: "Enabled" }) : h("span", { class: "badge b-plain", text: "Off" })],
      ["access", "Access"], ["allowed_tools", "Allowed tools"], ["last_test", "Last test", (c) => c.last_test ? (c.last_test.ok ? `OK, ${c.last_test.tools} tools, ${c.last_test.ms} ms` : h("span", { class: "err", text: c.last_test.error })) : "Not tested"],
      ["_", "", (c) => h("button", { class: "link", type: "button", text: "Remove", onclick: async () => {
        const v = await ask(`Remove ${c.name}?`, [], { submit: "Remove tool", intro: "The connection and its settings are removed. Its call history is kept." });
        if (v && await attempt(() => api(`/v1/connectors/${encodeURIComponent(c.connector_id)}`, { method: "DELETE" }), "Tool removed.")) route();
      } })]], { empty: "No tools connected yet." }),
    h("h2", { text: "Recent tool calls" }),
    table(data.recent_calls, [["ts", "When"], ["connector_id", "Tool server"], ["tool", "Tool"], ["case_id", "Case"], ["status", "Status"], ["requested_by", "Requested by"], ["approved_by", "Approved by"],
      ["latency_ms", "ms"], ["error", "Error"], ["_", "Decision", (c) => c.status === "pending_approval" ? h("div", { class: "row" },
        h("button", { class: "btn go", type: "button", text: "Approve", onclick: decide(c.id, true) }), h("button", { class: "btn danger", type: "button", text: "Refuse", onclick: decide(c.id, false) })) : ""]], { empty: "No calls yet." }));
}
function toolWizard(data, conn) {
  const st = { step: conn ? (conn.last_test && conn.last_test.ok ? 3 : 2) : 1, conn };
  const root = h("div", {});
  const steps = ["Connect", "Test and discover", "Choose tools and map fields", "Permissions", "Turn on for a workflow step"];
  const fields = data.case_fields || [];
  const render = () => {
    add(clear(root), [h("p", { class: "small" }, h("a", { href: "#/admin/tools", text: "Connected tools" })),
      head(st.conn ? `Set up ${st.conn.name}` : "Add a tool"),
      h("ol", { class: "steps" }, steps.map((s, i) => h("li", { class: i + 1 < st.step ? "done" : null, "aria-current": i + 1 === st.step ? "step" : null }, s, i + 1 < st.step ? h("span", { class: "sr-only", text: " (done)" }) : null)))]);
    const box = h("div", { class: "wiz" });
    root.append(box);
    [stepConnect, stepTest, stepTools, stepAccess, stepEnable][st.step - 1](box);
    const f = box.querySelector("input,select,button"); if (f) f.focus();
  };
  const c = () => st.conn || {};
  const nav = (back, next, nextLabel = "Next") => h("div", { class: "row" }, back ? h("button", { class: "btn quiet", type: "button", text: "Back", onclick: () => { st.step--; render(); } }) : null,
    next ? h("button", { class: "btn", type: "submit", text: nextLabel }) : null);
  const save = async (cfg) => {
    const body = { allowed_tools: c().allowed_tools || [], mapping: c().mapping || {}, access: c().access || "read", steps: c().steps || [], enabled: !!c().enabled, ...cfg };
    const out = await attempt(() => api(`/v1/connectors/${encodeURIComponent(c().connector_id)}/config`, { method: "POST", body }));
    if (out) st.conn = out.connector;
    return out;
  };

  function stepConnect(box) {
    const form = h("form", {},
      h("p", { text: "Where is the tool server? The demo server runs at http://127.0.0.1:8090/mcp." }),
      h("div", {}, h("label", { for: "w-name", text: "Name people will see" }), h("input", { id: "w-name", required: true, minlength: "2", value: c().name || "" })),
      sel("w-kind", "Kind", [["mcp", "MCP server"], ["http", "HTTP tool server"]], c().kind || "mcp"),
      h("div", {}, h("label", { for: "w-url", text: "Address (URL)" }), h("input", { id: "w-url", type: "url", required: true, size: "48", value: c().base_url || "" })),
      h("div", {}, h("label", { for: "w-secret", text: c().has_secret ? "Access token (saved; leave blank to keep it)" : "Access token (optional)" }), h("input", { id: "w-secret", type: "password", autocomplete: "off" })),
      h("div", {}, h("label", { for: "w-timeout", text: "Timeout in seconds" }), h("input", { id: "w-timeout", type: "number", min: "1", max: "60", value: c().timeout_s || 10 })),
      nav(false, true, "Save and continue"));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!form.reportValidity()) return;
      const name = $("#w-name").value.trim();
      const id = c().connector_id || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "tool";
      const body = { name, kind: $("#w-kind").value, base_url: $("#w-url").value.trim(), timeout_s: Number($("#w-timeout").value || 10) };
      if ($("#w-secret").value) body.secret = $("#w-secret").value;
      const out = await attempt(() => api(`/v1/connectors/${encodeURIComponent(id)}`, { method: "PUT", body }), "Saved. It stays off until you finish.");
      if (out) { st.conn = out.connector; st.step = 2; render(); }
    });
    box.append(form);
  }
  function stepTest(box) {
    const result = h("div", { "aria-live": "polite" });
    const lt = c().last_test;
    if (lt) result.append(lt.ok ? h("p", { class: "badge b-ok", text: `Connected. Found ${lt.tools} tools in ${lt.ms} ms.` }) : h("p", { class: "err", text: `Could not connect: ${lt.error}` }));
    const form = h("form", {}, h("p", { text: `Test the connection to ${c().base_url} and list the tools it offers.` }),
      h("button", { class: "btn quiet", type: "button", text: "Test connection", onclick: async () => {
        clear(result).append(h("p", { class: "muted", text: "Testing..." }));
        const out = await attempt(() => api(`/v1/connectors/${encodeURIComponent(c().connector_id)}/test`, { method: "POST" }));
        if (out) { st.conn = out.connector; render(); }
      } }), result, (c().tools || []).length ? table(c().tools, [["name", "Tool"], ["description", "What it does"], ["read_only", "Changes data?", (t) => t.read_only ? "No, read only" : h("span", { class: "badge b-warn", text: "Yes, writes" })]]) : null,
      nav(true, lt && lt.ok));
    form.addEventListener("submit", (e) => { e.preventDefault(); st.step = 3; render(); });
    box.append(form);
  }
  function stepTools(box) {
    const tools = c().tools || [];
    const allowed = new Set(c().allowed_tools || []);
    const mapping = JSON.parse(JSON.stringify(c().mapping || {}));
    const form = h("form", {}, h("p", { text: "Choose which tools cases may use, then say which case field fills each tool input. Unmapped inputs are left empty; nothing else from the case is shared." }));
    tools.forEach((t, ti) => {
      const props = Object.keys((t.input_schema || {}).properties || {});
      const req = new Set((t.input_schema || {}).required || []);
      form.append(h("fieldset", {}, h("legend", {}, h("label", { class: "inline" }, h("input", { type: "checkbox", name: "tool", value: t.name, checked: allowed.has(t.name) }), t.name,
        t.read_only ? "" : h("span", { class: "badge b-warn", text: "Writes" }))),
        h("p", { class: "small muted", text: t.description || "" }),
        props.length ? h("div", { class: "row" }, props.map((p, pi) => sel(`map-${ti}-${pi}`, `${p}${req.has(p) ? " (required)" : ""}`, [["", "Not mapped"], ...fields.map((f) => [f, human(f)])], (mapping[t.name] || {})[p])))
          : h("p", { class: "small muted", text: "Takes no inputs." })));
    });
    add(form, [nav(true, true, "Save and continue")]);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const chosen = [...form.querySelectorAll("input[name=tool]:checked")].map((i) => i.value);
      const map = {};
      tools.forEach((t, ti) => {
        if (!chosen.includes(t.name)) return;
        Object.keys((t.input_schema || {}).properties || {}).forEach((p, pi) => { const v = $(`#map-${ti}-${pi}`).value; if (v) (map[t.name] ||= {})[p] = v; });
      });
      const steps = (c().steps || []).filter((s) => chosen.includes(s.tool));
      if (await save({ allowed_tools: chosen, mapping: map, steps, enabled: false })) { toast("Tools and field mapping saved."); st.step = 4; render(); }
    });
    box.append(form);
  }
  function stepAccess(box) {
    const writes = (c().tools || []).filter((t) => (c().allowed_tools || []).includes(t.name) && !t.read_only);
    const form = h("form", {}, h("fieldset", {}, h("legend", { text: "What may this tool do?" }),
      h("label", { class: "inline" }, h("input", { type: "radio", name: "access", value: "read", checked: (c().access || "read") === "read" }), "Read only: it can look things up"),
      h("br"), h("label", { class: "inline" }, h("input", { type: "radio", name: "access", value: "write", checked: c().access === "write" }), "Read and write: it can change data in your system")),
      h("p", { class: "note", text: "Every call that writes waits for a person to approve it in Recent tool calls. The tool can never approve, sign off or release a payment here." }),
      writes.length ? h("p", { class: "small", text: `Allowed tools that write: ${writes.map((t) => t.name).join(", ")}. With read-only access they are blocked.` }) : null,
      nav(true, true, "Save and continue"));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (await save({ access: form.querySelector("input[name=access]:checked").value, enabled: false })) { st.step = 5; render(); }
    });
    box.append(form);
  }
  function stepEnable(box) {
    const wfs = (S.workflows || {}).workflows || {};
    const list = (c().steps || []).map((s) => ({ ...s }));
    const rows = h("div", {});
    const drawRows = () => {
      clear(rows).append(list.length ? table(list, [["workflow", "Workflow", (s) => (wfs[s.workflow] || {}).title || s.workflow], ["state", "When the case reaches", (s) => human(s.state)], ["tool", "Run tool"],
        ["required", "Must succeed", (s) => s.required ? "Yes, hold the case if it fails" : "No"], ["_", "", (s) => h("button", { class: "link", type: "button", text: "Remove", onclick: () => { list.splice(list.indexOf(s), 1); drawRows(); } })]])
        : h("p", { class: "muted", text: "No steps yet. Without a step the tool can still be called by hand." }));
    };
    drawRows();
    const wfSel = sel("s-wf", "Workflow", Object.entries(wfs).map(([k, w]) => [k, w.title]), Object.keys(wfs)[0]);
    const stateWrap = h("div", {});
    const drawStates = () => { const w = wfs[$("select", wfSel).value] || { states: {} }; clear(stateWrap).append(sel("s-state", "When the case reaches", Object.keys(w.states).map((s) => [s, human(s)]))); };
    $("select", wfSel).addEventListener("change", drawStates); drawStates();
    const toolSel = sel("s-tool", "Run tool", (c().allowed_tools || []).map((t) => [t, t]));
    const reqBox = h("label", { class: "inline" }, h("input", { type: "checkbox", id: "s-req" }), "Must succeed");
    const form = h("form", {}, h("h3", { text: "Run on a workflow step" }), rows,
      h("fieldset", {}, h("legend", { text: "Add a step" }), h("div", { class: "row" }, wfSel, stateWrap, toolSel, reqBox,
        h("button", { class: "btn quiet", type: "button", text: "Add step", onclick: () => {
          const t = $("#s-tool").value; if (!t) return toast("Allow at least one tool first.", true);
          list.push({ workflow: $("#s-wf").value, state: $("#s-state").value, tool: t, required: $("#s-req").checked }); drawRows();
        } }))),
      h("label", { class: "inline" }, h("input", { type: "checkbox", id: "s-enabled", checked: !!c().enabled }), "Turn this tool on"),
      nav(true, true, "Save and finish"));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (await save({ steps: list, enabled: $("#s-enabled").checked })) { toast($("#s-enabled").checked ? "Tool is on." : "Saved. The tool is off."); location.hash = "#/admin/tools"; }
    });
    box.append(form);
    if (!S.workflows) workflows().then(render);
  }
  render();
  return root;
}

// ---------- import / export ----------
function viewImport() {
  const out = h("div", { "aria-live": "polite" });
  const entity = sel("imp-entity", "Records", [["suppliers", "Suppliers"], ["contacts", "Contacts"]], "suppliers");
  const file = h("input", { type: "file", id: "imp-file", accept: ".xlsx", required: true });
  const form = h("form", { class: "filters" }, entity, h("div", {}, h("label", { for: "imp-file", text: "Excel file (.xlsx)" }), file),
    h("button", { class: "btn", type: "submit", text: "Preview import" }));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!file.files[0]) return toast("Choose an .xlsx file first.", true);
    const fd = new FormData(); fd.append("file", file.files[0]);
    const ent = $("#imp-entity").value;
    clear(out).append(h("p", { class: "muted", text: "Reading the file..." }));
    try { renderPreview(out, await api(`/v1/excel/${ent}/preview`, { method: "POST", form: fd })); }
    catch (err) { clear(out).append(h("p", { class: "err", text: err.message })); }
  });
  return h("div", {}, head("Import and export"),
    h("h2", { text: "Export" }), h("div", { class: "row" },
      h("button", { class: "btn quiet", type: "button", text: "Download suppliers.xlsx", onclick: () => download("/v1/excel/suppliers", "suppliers.xlsx") }),
      h("button", { class: "btn quiet", type: "button", text: "Download contacts.xlsx", onclick: () => download("/v1/excel/contacts", "contacts.xlsx") })),
    h("h2", { text: "Import" }), h("p", { class: "muted", text: "Upload an edited export. You see every change before anything is saved, and choose which value wins where the file and the system disagree." }),
    form, out);
}
function renderPreview(out, p) {
  const choice = {};
  const statusBadge = (s) => h("span", { class: "badge " + ({ new: "b-ok", same: "b-plain", conflict: "b-warn", invalid: "b-bad" }[s] || "b-plain"), text: human(s) });
  const rows = p.rows || [];
  const cols = rows.length ? Object.keys(rows[0].data) : [];
  const tbl = table(rows, [["row", "Row"], ["status", "Status", (r) => statusBadge(r.status)], ...cols.map((k) => [k, human(k), (r) => {
      const ch = (r.changes || {})[k];
      return ch ? h("span", {}, h("s", { text: ch.current ?? "" }), " ", h("b", { text: ch.file ?? "" })) : val(r.data[k]);
    }]), ["errors", "Problems", (r) => (r.errors || []).join("; ")],
    ["_", "Keep which?", (r) => {
      if (r.status !== "conflict") return "";
      choice[r.row] = "file";
      const name = `res-${r.row}`;
      return h("fieldset", { class: "row" }, h("legend", { class: "sr-only", text: `Row ${r.row}` }),
        h("label", { class: "inline" }, h("input", { type: "radio", name, value: "file", checked: true, onchange: () => { choice[r.row] = "file"; } }), "File"),
        h("label", { class: "inline" }, h("input", { type: "radio", name, value: "keep", onchange: () => { choice[r.row] = "keep"; } }), "Current"));
    }]], { empty: "The file has no rows." });
  const counts = p.counts || {};
  clear(out).append(h("h2", { text: `Preview of ${p.entity || "import"}` }),
    h("div", { class: "stats" }, Object.entries(counts).map(([k, n]) => h("div", { class: "stat" }, h("div", { class: "n", text: String(n) }), h("div", { class: "l", text: human(k) })))),
    h("p", { class: "small muted", text: "Changed values show the current value struck through, then the file's value. Invalid rows are skipped." }), tbl,
    h("div", { class: "row" }, h("button", { class: "btn", type: "button", text: "Apply import", onclick: async () => {
      const res = await attempt(() => api(`/v1/imports/${encodeURIComponent(p.batch_id)}/commit`, { method: "POST", body: { resolutions: Object.fromEntries(Object.entries(choice).map(([k, v]) => [String(k), v])) } }));
      if (res) {
        add(clear(out), [h("p", {}, h("span", { class: "badge b-ok", text: `Applied ${res.applied}, skipped ${res.skipped}.` }),
          res.awaiting_second_approval ? [" ", h("span", { class: "badge b-warn", text: `${res.awaiting_second_approval} waiting for a second approval` })] : null),
          res.note ? h("p", { class: "note", text: res.note }) : null,
          res.awaiting_second_approval ? h("p", {}, h("a", { href: "#/crm", text: "See supplier changes waiting for approval" })) : null]);
        toast("Import applied.");
      }
    } })));
}

// ---------- company systems (Odoo, Zoho Books): read-only pull into import previews ----------
const SOURCE_KINDS = [["odoo", "Odoo"], ["zoho_books", "Zoho Books"]];
const SOURCE_LATER = ["SAP", "QuickBooks", "Tally"];  // shown in the picker as coming soon
const ZOHO_REGIONS = [["in", "India (zoho.in)"], ["com", "United States (zoho.com)"], ["eu", "Europe (zoho.eu)"], ["com.au", "Australia"], ["jp", "Japan"], ["ca", "Canada"], ["sa", "Saudi Arabia"]];
async function connectSource(existing) {
  const kind = existing ? existing.kind : (await ask("Connect a system", [{ name: "kind", label: "Which system?", type: "select", options: [...SOURCE_KINDS, ...SOURCE_LATER.map((n) => [n, `${n} (coming soon)`, true])], required: true }],
    { submit: "Next", intro: "We only read suppliers and their contacts. Nothing is ever written to your system." }) || {}).kind;
  if (!kind) return;
  const c = (existing && existing.config) || {};
  const common = [{ name: "source_id", label: "Short id", required: true, value: existing ? existing.source_id : kind === "odoo" ? "odoo" : "zoho-books", hint: "Lower-case letters, digits and dashes." },
    { name: "name", label: "Name", required: true, value: existing ? existing.name : SOURCE_KINDS.find(([k]) => k === kind)[1] }];
  const keep = existing ? " Leave empty to keep the saved one." : "";
  const fields = kind === "odoo" ? [...common,
    { name: "url", label: "Odoo address", required: true, value: existing ? existing.base_url : "https://", hint: "For example https://yourcompany.odoo.com" },
    { name: "database", label: "Database name", required: true, value: c.database || "" },
    { name: "username", label: "User (login e-mail)", required: true, value: c.username || "" },
    { name: "api_key", label: "API key", type: "password", required: !existing, hint: "Odoo: Preferences, Account Security, New API Key." + keep }]
    : [...common,
    { name: "organization_id", label: "Organization id", required: true, value: c.organization_id || "", hint: "Zoho Books: Settings, Organization Profile." },
    { name: "region", label: "Data centre", type: "select", options: ZOHO_REGIONS, required: true, value: c.region || "in" },
    { name: "client_id", label: "Client id", required: !existing, hint: "From a Self Client in the Zoho API console." + keep },
    { name: "client_secret", label: "Client secret", type: "password", required: !existing },
    { name: "refresh_token", label: "Refresh token", type: "password", required: !existing, hint: "Scope ZohoBooks.contacts.READ is enough." }];
  const v = await ask(existing ? `Change ${existing.name}` : `Connect ${SOURCE_KINDS.find(([k]) => k === kind)[1]}`, fields, { submit: "Save" });
  if (!v) return;
  const secretKeys = kind === "odoo" ? ["api_key"] : ["client_id", "client_secret", "refresh_token"];
  const secret = secretKeys.every((k) => v[k]) ? Object.fromEntries(secretKeys.map((k) => [k, v[k]])) : null;
  const body = { kind, name: v.name, ...(kind === "odoo" ? { url: v.url, database: v.database, username: v.username } : { organization_id: v.organization_id, region: v.region }), ...(secret ? { secret } : {}) };
  const out = await attempt(() => api(`/v1/sources/${encodeURIComponent(v.source_id.trim().toLowerCase())}`, { method: "PUT", body }), "Saved.");
  if (out) route();
}
async function viewSources() {
  const data = await api("/v1/sources");
  const act = (s, what) => async () => {
    if (what === "test") { const o = await attempt(() => api(`/v1/sources/${encodeURIComponent(s.source_id)}/test`, { method: "POST" })); if (o) toast(o.message, !o.ok); return; }
    if (what === "sync") {
      toast(`Reading from ${s.name}...`);
      const o = await attempt(() => api(`/v1/sources/${encodeURIComponent(s.source_id)}/sync`, { method: "POST" }));
      if (o) { toast(Object.keys(o.batches).length ? "Read. Review the previews below." : "Nothing to import."); route(); }
      return;
    }
    const ok = await ask(`Remove ${s.name}?`, [], { submit: "Remove", intro: "The connection and its saved credential are removed. Records already imported stay." });
    if (ok && await attempt(() => api(`/v1/sources/${encodeURIComponent(s.source_id)}`, { method: "DELETE" }), "Removed.")) route();
  };
  const last = (s) => {
    const l = s.last_sync;
    if (!l) return "Never";
    if (!l.ok) return h("span", { class: "err", text: `${fmtDate(l.at)}: ${l.error}` });
    const links = Object.entries(l.batches || {}).map(([e, b]) => h("a", { href: `#/admin/import/${encodeURIComponent(b.batch_id)}`, text: `${human(e)}: ${b.counts.new} new, ${b.counts.conflict} changed` }));
    return h("span", {}, fmtDate(l.at), links.length ? h("br") : null, ...links.flatMap((a, i) => i ? [", ", a] : [a]));
  };
  return h("div", {}, head("Company systems", h("button", { class: "btn", type: "button", text: "Connect a system", onclick: () => connectSource(null) })),
    h("p", { class: "muted", text: "Connect your accounting system to bring in suppliers and their contacts. We only read; every sync becomes a preview you review and apply, and bank details never come from here (they change only with a second person's approval). Connected systems are read again every 6 hours." }),
    h("p", { class: "small" }, "Brings in: suppliers and contacts. Purchase orders and bills ", chip()),
    table(data.sources, [["name", "System", (s) => h("span", {}, h("b", { text: s.name }), h("div", { class: "small muted", text: `${SOURCE_KINDS.find(([k]) => k === s.kind)?.[1] || s.kind}, ${s.base_url}` }))],
      ["enabled", "Status", (s) => s.enabled ? h("span", { class: "badge b-ok", text: "On" }) : h("span", { class: "badge b-plain", text: "Off" })],
      ["last_sync", "Last read", last],
      ["_", "", (s) => h("div", { class: "row" },
        h("button", { class: "btn quiet", type: "button", text: "Test", onclick: act(s, "test") }),
        h("button", { class: "btn", type: "button", text: "Sync now", onclick: act(s, "sync") }),
        h("button", { class: "link", type: "button", text: "Change", onclick: () => connectSource(s) }),
        h("button", { class: "link", type: "button", text: "Remove", onclick: act(s, "remove") }))]],
    { empty: "No systems connected yet. Connect Odoo or Zoho Books to bring in your suppliers." }));
}
async function viewImportBatch(id) {
  const out = h("div", { "aria-live": "polite" });
  const p = await api(`/v1/imports/${encodeURIComponent(id)}`);
  if (p.status !== "preview") return h("div", {}, head("Import"), h("p", {}, h("a", { href: "#/admin/sources", text: "Company systems" })),
    h("p", { text: `This import is already ${human(p.status)}.` }));
  renderPreview(out, p);
  return h("div", {}, head("Review import"), h("p", { class: "small" }, h("a", { href: "#/admin/sources", text: "Company systems" })),
    h("p", { class: "muted", text: `From ${p.source}. Nothing has changed yet: check the rows, then apply.` }), out);
}

// cases detail needs its own segment
ROUTES.cases = (parts, params) => parts[0] ? viewCase(parts[0]) : viewCases(parts, params);

boot();


// ---------- assistant: full page ----------
async function viewAssistant(parts) {
  const [convs, info] = await Promise.all([api("/v1/assistant/conversations"), api("/v1/assistant/agents")]);
  let current = parts[0] || null;
  const list = h("ul", { class: "conv-list" });
  const log = h("div", { class: "thread", "aria-live": "polite" });
  const ta = h("textarea", { id: "as-q", rows: 1, maxlength: 2000, placeholder: "Ask about a case, PO, supplier, payments due or a policy" });
  const sendBtn = h("button", { class: "send", type: "submit", "aria-label": "Send" });
  sendBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h13M13 6l6 6-6 6"/></svg>';
  const form = h("form", { class: "composer" }, h("label", { for: "as-q", class: "sr-only", text: "Message the assistant" }), ta, sendBtn);
  const reset = wireComposer(form, ta);
  let busy = false;

  async function send(text) {
    text = (text || "").trim();
    if (text.length < 2 || busy) return;
    busy = true; reset(); sendBtn.disabled = true;
    try {
      const fresh = !current;
      current = await exchange(log, current, text);
      if (fresh) history.replaceState(null, "", `#/assistant/${current}`);
      AI.conv = current; sessionStorage.setItem("ai-conv", current); AI.loaded = false;  // the popup continues this chat
      renderList((await api("/v1/assistant/conversations")).items);
    } finally { busy = false; sendBtn.disabled = false; ta.focus(); }
  }
  form.addEventListener("submit", (e) => { e.preventDefault(); send(ta.value); });

  function renderList(items) {
    clear(list).append(h("li", { class: "new" }, h("a", { class: "btn quiet", href: "#/assistant", text: "+ New conversation" })));
    for (const c of items) list.append(h("li", { class: c.conversation_id === current ? "on" : "" },
      h("a", { href: `#/assistant/${c.conversation_id}`, text: c.title, "aria-current": c.conversation_id === current ? "page" : null }),
      h("div", { class: "small muted", text: fmtDate(c.updated_at) })));
  }

  if (current) {
    const c = await api(`/v1/assistant/conversations/${current}`);
    for (const t of c.turns) log.append(t.role === "user" ? msgUser(t.content) : msgAssistant(t.content, t.data));
  }
  if (!log.children.length) log.append(suggestions(send));
  renderList(convs.items);
  setTimeout(() => { log.scrollTop = log.scrollHeight; ta.focus(); }, 0);

  const agentsPanel = h("details", { class: "agents-panel" }, h("summary", { text: `Agents and tools · model: ${info.provider} · search: ${info.retriever}${info.embeddings ? " + " + info.embeddings : ""}` }),
    table(info.agents, [["title", "Agent"], ["kind", "Kind", (a) => human(a.kind)], ["description", "Does"],
      ["tools", "Tools", (a) => (a.tools || []).join(", ")], ["card_url", "A2A card", (a) => h("a", { href: a.card_url, text: "card" })]]));

  return h("div", {}, head("Assistant"), agentsPanel,
    h("div", { class: "as-grid" }, h("nav", { class: "as-convs", "aria-label": "Conversations" }, list),
      h("section", { class: "as-main" }, log, form, h("p", { class: "composer-hint", text: "Enter to send · Shift+Enter for a new line · the assistant reads, it never changes anything" }))));
}
