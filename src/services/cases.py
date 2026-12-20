"""Cases: the one place where a case changes state. Every change goes through `_apply`, which checks the declared
workflow (workflow/definitions.py), the actor's permission and the transition's guards, then writes the new state,
an append-only hash-chained case event, the tasks and notifications of the new state, and an outbox event, all in
the caller's transaction.

Corrections and waivers never overwrite anything: they are new rows, and they send the case back to verification,
which revokes approvals that no longer match the checks they were given on."""

import hashlib
import json
from datetime import UTC, datetime, timedelta

from psycopg.types.json import Jsonb
from pydantic import ValidationError

from core.models import Invoice
from core.policy import CODES
from core.models import Severity
from services import events
from services.rbac import HUMAN_ROLES
from services.runtime import AppError, Ctx
from workflow.definitions import AUDIT, CLASSES, CLOSE, PO_APPROVE, RELEASE, SYSTEM, WORK, WORKFLOWS, T, Workflow

SOD_WORK_ACTIONS = ("correct", "waive", "dispute", "resolve_dispute", "confirm_form", "reclassify", "retry", "reopen", "reject",
                    "goods_confirmed", "resubmit")
# Steps that wait for one sign-off: only people who may give it can be assigned.
SIGN_OFF = {"awaiting_audit": AUDIT, "payment_queued": RELEASE, "awaiting_approval": PO_APPROVE}
# Permissions that sign something off or override a control: only ever a signed-in person, whatever a token's scopes say.
HUMAN_ONLY = {"audit.decide", "payment.release", "po.approve", "finding.waive", "case.reopen", "ticket.close"}
INVOICE_FIELDS = {"supplier_name", "invoice_number", "invoice_date", "po_ref", "payment_terms_days", "currency", "tax_rate",
                  "net", "tax", "total", "bank", "lines"}
TICKET_FIELDS = {"po_ref", "summary", "location", "stock_item"}
REASON_MAX = 1000


def case_id_for(sha256: str) -> str:
    return "C-" + sha256[:10].upper()


def wf(case: dict) -> Workflow:
    return WORKFLOWS[case["workflow"]]


# ---------------- creation (inside the ingestion transaction) ----------------
def open_case(conn, tenant: str, document_id: str, sha256: str, klass: dict, title: str, supplier_id=None,
              amount=None, currency=None, actor: str = "system", actor_kind: str = "system") -> str:
    """Create the case for a newly ingested document and announce it. Same document -> same case id -> no-op."""
    w = WORKFLOWS[klass["class"]]
    cid = case_id_for(sha256)
    due = datetime.now(UTC) + timedelta(hours=w.sla_hours)
    row = conn.execute(
        "insert into case_file (tenant_id, case_id, document_id, workflow, state, department, priority, due_at, title,"
        " class_confidence, class_signals, supplier_id, amount, currency) values (%s,%s,%s,%s,'received',%s,%s,%s,%s,%s,%s,%s,%s,%s)"
        " on conflict do nothing returning case_id",
        (tenant, cid, document_id, w.name, w.department, w.priority, due, title[:200], klass["confidence"], klass["signals"],
         supplier_id, amount, currency)).fetchone()
    if row:
        record_event(conn, tenant, cid, actor, actor_kind, "received", None, "received", None,
               {"document_id": document_id, "class": klass})
        events.emit(conn, tenant, "case.entered", cid, f"enter:{cid}:1", {"state": "received", "version": 1})
    return cid


# ---------------- reading ----------------
def load(conn, case_id: str, lock: bool = False) -> dict:
    row = conn.execute("select * from case_file where case_id = %s" + (" for update" if lock else ""), (case_id,)).fetchone()
    if row is None:
        raise AppError("NOT_FOUND", f"Case {case_id} not found in this tenant.")
    return row


def latest_check(conn, case_id: str) -> dict | None:
    return conn.execute("select * from check_run where case_id = %s order by run_no desc limit 1", (case_id,)).fetchone()


def corrections(conn, case_id: str) -> dict:
    out = {}
    for r in conn.execute("select field, new_value from correction where case_id = %s order by id", (case_id,)):
        out[r["field"]] = r["new_value"]
    return out


def effective_fields(conn, case: dict) -> dict:
    """Extracted fields (confident ones only) with human corrections applied on top: what the checks use."""
    row = conn.execute("select fields from invoice where invoice_id = %s", (case["document_id"],)).fetchone()
    fields = dict(row["fields"]) if row else {}
    for k, v in corrections(conn, case["case_id"]).items():
        if k.startswith("bank."):
            fields["bank"] = {**(fields.get("bank") or {}), k.split(".", 1)[1]: v}
        else:
            fields[k] = v
    return fields


def live_approval(conn, case_id: str, kind: str) -> dict | None:
    return conn.execute("select * from approval where case_id = %s and kind = %s and decision in ('approved','released') "
                        "and revoked_at is null order by id desc limit 1", (case_id, kind)).fetchone()


# ---------------- the one way a case changes state ----------------
def record_event(conn, tenant, case_id, actor, actor_kind, action, from_state, to_state, reason, data):
    conn.execute("insert into case_event (tenant_id, case_id, actor, actor_kind, action, from_state, to_state, reason, data,"
                 " prev_hash, hash) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,'','')",
                 (tenant, case_id, actor, actor_kind, action, from_state, to_state, reason,
                  Jsonb(json.loads(json.dumps(data or {}, default=str)))))


def workers_on(conn, case: dict) -> set[str]:
    return {r["actor"] for r in conn.execute("select distinct actor from case_event where case_id = %s and action = any(%s)",
                                             (case["case_id"], list(SOD_WORK_ACTIONS)))}


def preparers(conn, case: dict) -> set[str]:
    """Everyone who uploaded or worked on the case: none of them may approve it."""
    up = conn.execute("select ingested_by from document where document_id = %s", (case["document_id"],)).fetchone()
    return workers_on(conn, case) | ({up["ingested_by"]} if up else set())


def step_permissions(case: dict) -> set[str]:
    """The permissions that let a person do the current step (none while the system is working)."""
    s = case["state"]
    return {SIGN_OFF[s]} if s in SIGN_OFF else {t.by for t in wf(case).allowed(s) if t.by != SYSTEM}


def can_assign(p, case: dict) -> bool:
    return WORK in p.scopes or bool(step_permissions(case) & p.scopes)


def assignees(conn, case: dict) -> list[dict]:
    """Active people who can do the current step; for a sign-off, not the people who prepared the case."""
    need, barred = step_permissions(case), preparers(conn, case) if case["state"] in SIGN_OFF else set()
    return [{"user_id": u["user_id"], "display_name": u["display_name"]} for u in conn.execute(
                "select user_id, display_name, role from app_user where active order by display_name")
            if u["user_id"] not in barred and (not need or need & set(HUMAN_ROLES.get(u["role"], ())))]


def check_guards(conn, case: dict, t: T, p, data: dict) -> None:
    w = wf(case)
    for g in t.guards:
        if g == "human" and not p.human:
            raise AppError("FORBIDDEN", f"'{t.label or t.action}' must be done by a signed-in person, not by "
                                        f"{p.kind} '{p.principal}'. Agents and tools never sign off.")
        elif g == "sod_audit":
            if p.principal in preparers(conn, case):
                raise AppError("FORBIDDEN", "Separation of duties: you uploaded, corrected, waived or prepared this case, "
                                            "so someone else must approve it.")
        elif g == "sod_release":
            appr = live_approval(conn, case["case_id"], "audit")
            workers = workers_on(conn, case)
            if (appr and appr["actor"] == p.principal) or p.principal in workers:
                raise AppError("FORBIDDEN", "Separation of duties: the person who approved or worked on this case cannot "
                                            "release its payment.")
        elif g == "sod_close":
            resolver = conn.execute("select actor from case_event where case_id = %s and action = 'resolve' order by id desc limit 1",
                                    (case["case_id"],)).fetchone()
            if resolver and resolver["actor"] == p.principal:
                raise AppError("FORBIDDEN", "Separation of duties: the person who resolved this cannot also close it.")
        elif g == "clean":
            chk = latest_check(conn, case["case_id"])
            if chk is None or open_findings(chk):
                raise AppError("CONFLICT", "There are open findings on the latest checks; it cannot be approved.")
        elif g == "fresh_checks":
            chk = latest_check(conn, case["case_id"])
            if chk is None or chk["checks_not_performed"]:
                raise AppError("CONFLICT", "Not every required check was performed; it cannot be approved. Retry when the "
                                           "reference data is available.")
            missing = [c for c in w.required_checks if c not in chk["checks_performed"]]
            if missing:
                raise AppError("CONFLICT", f"Required checks not performed: {', '.join(missing)}.")
        elif g == "approval_valid":
            appr, chk = live_approval(conn, case["case_id"], "audit"), latest_check(conn, case["case_id"])
            if appr is None or chk is None or appr["basis_hash"] != chk["inputs_hash"]:
                raise AppError("CONFLICT", "The audit approval is no longer valid (the case changed after approval). "
                                           "It must be verified and approved again.")
        elif g == "soft_only":
            code = data.get("code")
            chk = latest_check(conn, case["case_id"])
            f = next((f for f in (chk["findings"] if chk else []) if f["code"] == code and not f.get("waived")), None)
            if f is None:
                raise AppError("VALIDATION_ERROR", f"No open finding {code!r} on the latest checks.")
            if CODES.get(code) != Severity.SOFT:
                raise AppError("FORBIDDEN", f"{code} is a hard finding and cannot be waived; the case can only be rejected.")
            if code == "MISSING_DATA":
                raise AppError("FORBIDDEN", "Missing data cannot be waived: correct the missing field instead, so the checks "
                                            "and the payment use a real value.")
        elif g == "form_complete":
            form = latest_form(conn, case["case_id"])
            missing = [f["label"] for f in (form["fields"] if form else []) if f.get("required") and f.get("value") in (None, "")]
            if missing:
                raise AppError("CONFLICT", f"Form fields still empty: {', '.join(missing)}. Correct them first.")


def open_findings(check: dict) -> list[dict]:
    return [f for f in check["findings"] if not f.get("waived") and f.get("severity") in ("hard", "soft")]


def latest_form(conn, case_id: str) -> dict | None:
    return conn.execute("select * from form where case_id = %s order by version desc limit 1", (case_id,)).fetchone()


def _apply(conn, case: dict, t: T, actor: str, actor_kind: str, reason: str | None, data: dict | None = None) -> dict:
    tenant, cid, frm = case["tenant_id"], case["case_id"], case["state"]
    version = case["version"] + 1
    conn.execute("update case_file set state = %s, version = %s, updated_at = now(), "
                 "hold_reason = case when %s = 'on_hold' then %s else null end where case_id = %s",
                 (t.dst, version, t.dst, reason, cid))
    record_event(conn, tenant, cid, actor, actor_kind, t.action, frm, t.dst, reason, data)
    # Tasks follow the state: the old state's tasks close, the new state's task opens for its department.
    conn.execute("update task set status = case when %s = 'system' then 'cancelled' else 'done' end, done_at = now(), "
                 "done_by = %s, note = %s where case_id = %s and status = 'open'",
                 (actor_kind, actor, f"{t.action} -> {t.dst}", cid))
    moved = {**case, "state": t.dst, "version": version}
    if case["owner"] and t.dst in STATE_TASKS and case["owner"] not in {u["user_id"] for u in assignees(conn, moved)}:
        conn.execute("update case_file set owner = null where case_id = %s", (cid,))  # they cannot do the new step
        moved["owner"] = None
    _open_task(conn, moved)
    if t.by == AUDIT and reason:  # returned or rejected: the people who prepared it need the reason
        notify(conn, tenant, f"role:{wf(case).owner_role}", cid,
               f"{'Returned' if t.dst == 'exceptions' else 'Rejected'} by auditor {actor}: {reason} ({case['title']})")
    events.emit(conn, tenant, "case.entered", cid, f"enter:{cid}:{version}", {"state": t.dst, "version": version})
    return moved


STATE_TASKS = {  # state -> (department or None = workflow's, task title, role to notify)
    "triage": ("triage", "Say what this document is", "ap_clerk"),
    "exceptions": (None, "Resolve exceptions", None),
    "disputed": ("procurement", "Dispute with supplier: get a credit note or corrected invoice", "dept_staff"),
    "form_review": (None, "Confirm uncertain form fields", None),
    "awaiting_audit": ("audit", "Audit decision", "auditor"),
    "payment_queued": ("payments", "Release or reject payment", "payments"),
    "awaiting_goods": ("warehouse", "Confirm returned goods arrived", "dept_staff"),
    "awaiting_approval": ("procurement", "Approve purchase order", "manager"),
    "open": (None, "Pick up and resolve", None),
    "in_progress": (None, "Resolve", None),
    "resolved": (None, "Close the resolved issue", None),
    "on_hold": (None, "A step failed: retry when the cause is fixed", None),
}


def _open_task(conn, case: dict) -> None:
    spec = STATE_TASKS.get(case["state"])
    if spec is None:
        return
    w = wf(case)
    dept, title, role = spec[0] or w.department, spec[1], spec[2] or w.owner_role
    close = w.get(case["state"], "close")
    if close is not None and close.by == CLOSE:  # only a manager may close: they get the task
        role = "manager"
    priority = case["priority"]
    due = datetime.now(UTC) + timedelta(hours=w.sla_hours if priority != "critical" else 4)
    conn.execute("insert into task (tenant_id, case_id, kind, department, title, priority, due_at) values (%s,%s,%s,%s,%s,%s,%s)",
                 (case["tenant_id"], case["case_id"], case["state"], dept, f"{title}: {case['title']}"[:200], priority, due))
    notify(conn, case["tenant_id"], f"role:{role}", case["case_id"], f"{title} — {case['title']} ({w.title}, {priority})")
    if priority == "critical":
        notify(conn, case["tenant_id"], "role:manager", case["case_id"], f"CRITICAL: {case['title']} needs attention now")


def notify(conn, tenant, recipient, case_id, message):
    conn.execute("insert into notification (tenant_id, recipient, case_id, message) values (%s,%s,%s,%s)",
                 (tenant, recipient, case_id, message[:300]))


def system_transition(conn, case: dict, action: str, reason: str | None = None, data: dict | None = None) -> dict:
    t = wf(case).get(case["state"], action)
    if t is None or t.by != SYSTEM:
        raise RuntimeError(f"workflow {case['workflow']}: no system action {action!r} from {case['state']!r}")
    return _apply(conn, case, t, "system", "system", reason, data)


def revoke_approvals(conn, case: dict, reason: str) -> int:
    """Approvals given on earlier checks stop being valid; a queued payment for them is cancelled. History stays."""
    n = conn.execute("update approval set revoked_at = now(), revoked_reason = %s where case_id = %s and revoked_at is null "
                     "and decision in ('approved','released') and kind <> 'payment_release'", (reason, case["case_id"])).rowcount
    p = conn.execute("update payment set status = 'cancelled', reason = %s, decided_at = now(), decided_by = 'system' "
                     "where case_id = %s and status = 'queued'", (reason, case["case_id"])).rowcount
    if n or p:
        record_event(conn, case["tenant_id"], case["case_id"], "system", "system", "approval_revoked", case["state"], case["state"],
               reason, {"approvals_revoked": n, "payments_cancelled": p})
    return n


# ---------------- actions by people (and, where allowed, agents) ----------------
def act(ctx: Ctx, case_id: str, action: str, reason: str | None = None, version: int | None = None,
        data: dict | None = None) -> dict:
    """Take a declared workflow action on a case. `version` is the case version the person was looking at: if the
    case changed since, the action is refused (CONFLICT) instead of applied to something they did not see."""
    conn, p, data = ctx.conn, ctx.p, dict(data or {})
    case = load(conn, case_id, lock=True)
    w = wf(case)
    t = w.get(case["state"], action)
    if t is None:
        allowed = [x.action for x in w.allowed(case["state"]) if x.by != SYSTEM]
        raise AppError("CONFLICT", f"'{action}' is not possible while the case is '{case['state']}'. "
                                   f"Possible now: {', '.join(allowed) or 'nothing (waiting for the system)'}.")
    if t.by == SYSTEM:
        raise AppError("FORBIDDEN", f"'{action}' is done by the system only.")
    if t.by not in p.scopes:
        raise AppError("FORBIDDEN", f"'{t.label or action}' needs permission '{t.by}'; your role ({p.role}) does not have it.")
    if t.by in HUMAN_ONLY and not p.human:
        raise AppError("FORBIDDEN", f"'{t.label or action}' must be done by a signed-in person. Agents and tools never sign off.")
    if version is not None and version != case["version"]:
        raise AppError("CONFLICT", f"The case changed since you opened it (version {version} -> {case['version']}). "
                                   "Reload it and try again.")
    reason = (reason or "").strip() or None
    if t.reason and not reason:
        raise AppError("VALIDATION_ERROR", f"'{t.label or action}' needs a reason.")
    if reason and len(reason) > REASON_MAX:
        raise AppError("VALIDATION_ERROR", f"Reason is longer than {REASON_MAX} characters.")
    check_guards(conn, case, t, p, data)
    kind = "human" if p.human else p.kind

    pre = PRE_ACTIONS.get(action)
    if pre:
        data = pre(conn, case, p, reason, data) or data
    new = _apply(conn, case, t, p.principal, kind, reason, data)
    return {"case_id": case_id, "action": action, "from_state": case["state"], "state": new["state"], "version": new["version"]}


def _pre_correct(conn, case, p, reason, data):
    field, value = data.get("field"), data.get("value")
    allowed = INVOICE_FIELDS | {f"bank.{k}" for k in ("number", "swift", "account_name")}
    ticket = wf(case).kind == "ticket"
    if ticket:
        allowed = TICKET_FIELDS
    if field not in allowed:
        raise AppError("VALIDATION_ERROR", f"Field {field!r} cannot be corrected here. Allowed: {', '.join(sorted(allowed))}.")
    if field in INVOICE_FIELDS | {"bank.number", "bank.swift", "bank.account_name"} and not ticket:
        fields = effective_fields(conn, case)
        trial = dict(fields)
        if field.startswith("bank."):
            trial["bank"] = {**(trial.get("bank") or {}), field.split(".", 1)[1]: value}
        else:
            trial[field] = value
        try:
            Invoice.model_validate({k: v for k, v in trial.items() if k in INVOICE_FIELDS | {"text"}})
        except ValidationError as e:
            raise AppError("VALIDATION_ERROR", f"{field}: {e.errors()[0]['msg']}") from None
        old = fields.get(field) if not field.startswith("bank.") else (fields.get("bank") or {}).get(field.split(".", 1)[1])
    else:
        old = corrections(conn, case["case_id"]).get(field)
    conn.execute("insert into correction (tenant_id, case_id, field, old_value, new_value, actor, reason) values (%s,%s,%s,%s,%s,%s,%s)",
                 (case["tenant_id"], case["case_id"], field, Jsonb(old), Jsonb(value), p.principal, reason))
    revoke_approvals(conn, case, f"Field {field} corrected by {p.principal}: {reason}")
    return {"field": field, "old": old, "new": value}


def _pre_waive(conn, case, p, reason, data):
    chk = latest_check(conn, case["case_id"])
    f = next(f for f in chk["findings"] if f["code"] == data["code"] and not f.get("waived"))
    conn.execute("insert into waiver (tenant_id, case_id, code, evidence_hash, actor, reason) values (%s,%s,%s,%s,%s,%s)",
                 (case["tenant_id"], case["case_id"], f["code"], evidence_hash(f), p.principal, reason))
    return {"code": f["code"], "message": f["message"]}


def _pre_reclassify(conn, case, p, reason, data):
    klass = data.get("class")
    if klass not in CLASSES:
        raise AppError("VALIDATION_ERROR", f"class must be one of {', '.join(CLASSES)}.")
    w, before = WORKFLOWS[klass], case["workflow"]
    conn.execute("update case_file set workflow = %s, department = %s, priority = %s, due_at = now() + make_interval(hours => %s),"
                 " class_confidence = 1.0, class_signals = %s where case_id = %s",
                 (klass, w.department, w.priority, w.sla_hours, [f"set by {p.principal}"], case["case_id"]))
    case.update(workflow=klass, department=w.department, priority=w.priority)
    revoke_approvals(conn, case, f"Reclassified as {klass} by {p.principal}")
    return {"from": before, "class": klass}


def _pre_decision(kind: str, decision: str):
    def pre(conn, case, p, reason, data):
        chk = latest_check(conn, case["case_id"])
        conn.execute("insert into approval (tenant_id, case_id, kind, decision, actor, reason, basis_hash) values (%s,%s,%s,%s,%s,%s,%s)",
                     (case["tenant_id"], case["case_id"], kind, decision, p.principal, reason, chk["inputs_hash"] if chk else "none"))
        return {**data, "basis_hash": chk["inputs_hash"] if chk else None}
    return pre


def _pre_release(conn, case, p, reason, data):
    pay = conn.execute("select * from payment where case_id = %s and status = 'queued' for update", (case["case_id"],)).fetchone()
    if pay is None:
        raise AppError("CONFLICT", "There is no queued payment for this case.")
    chk = latest_check(conn, case["case_id"])
    conn.execute("update payment set status = 'released', decided_by = %s, decided_at = now(), reason = %s where payment_id = %s",
                 (p.principal, reason, pay["payment_id"]))
    conn.execute("insert into approval (tenant_id, case_id, kind, decision, actor, reason, basis_hash) values (%s,%s,'payment_release',"
                 "'released',%s,%s,%s)", (case["tenant_id"], case["case_id"], p.principal, reason, chk["inputs_hash"]))
    return {"payment_id": pay["payment_id"], "amount": str(pay["amount"]), "currency": pay["currency"],
            "note": "Recorded as released. This system does not move money."}


def _pre_reject_payment(conn, case, p, reason, data):
    pay = conn.execute("select * from payment where case_id = %s and status = 'queued' for update", (case["case_id"],)).fetchone()
    if pay is None:
        raise AppError("CONFLICT", "There is no queued payment for this case.")
    conn.execute("update payment set status = 'rejected', decided_by = %s, decided_at = now(), reason = %s where payment_id = %s",
                 (p.principal, reason, pay["payment_id"]))
    revoke_approvals(conn, case, f"Payment rejected by {p.principal}: {reason}")
    return {"payment_id": pay["payment_id"]}


def _pre_reopen(conn, case, p, reason, data):
    revoke_approvals(conn, case, f"Reopened by {p.principal}: {reason}")


PRE_ACTIONS = {"correct": _pre_correct, "waive": _pre_waive, "reclassify": _pre_reclassify,
               "audit_approve": _pre_decision("audit", "approved"), "audit_reject": _pre_decision("audit", "rejected"),
               "audit_return": _pre_decision("audit", "returned"), "po_approve": _pre_decision("po_approval", "approved"),
               "release_payment": _pre_release, "reject_payment": _pre_reject_payment, "reopen": _pre_reopen}


def evidence_hash(f: dict) -> str:
    return hashlib.sha256(json.dumps([f["code"], f.get("evidence") or {}], sort_keys=True, default=str).encode()).hexdigest()


# ---------------- assignment (not a state change) ----------------
def assign(ctx: Ctx, case_id: str, user_id: str | None, version: int | None = None) -> dict:
    case = load(ctx.conn, case_id, lock=True)
    if not can_assign(ctx.p, case):
        raise AppError("FORBIDDEN", "Only people who can do this step, AP clerks and managers can assign it.")
    if version is not None and version != case["version"]:
        raise AppError("CONFLICT", "The case changed since you opened it. Reload and try again.")
    if user_id and not ctx.conn.execute("select 1 from app_user where user_id = %s and active", (user_id,)).fetchone():
        raise AppError("VALIDATION_ERROR", f"No active user {user_id!r} in this tenant.")
    if user_id and user_id not in {u["user_id"] for u in assignees(ctx.conn, case)}:
        raise AppError("VALIDATION_ERROR", f"{user_id} cannot take this step: their role does not allow it, or they prepared the case.")
    ctx.conn.execute("update case_file set owner = %s, version = version + 1, updated_at = now() where case_id = %s", (user_id, case_id))
    record_event(ctx.conn, case["tenant_id"], case_id, ctx.p.principal, "human" if ctx.p.human else ctx.p.kind, "assign",
           case["state"], case["state"], None, {"owner": user_id})
    if user_id:
        notify(ctx.conn, case["tenant_id"], f"user:{user_id}", case_id, f"Assigned to you: {case['title']}")
    return {"case_id": case_id, "owner": user_id, "version": case["version"] + 1}

