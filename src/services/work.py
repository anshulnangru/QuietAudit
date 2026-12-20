"""Read side of the case workflows: queues, case detail (timeline, evidence, forms, approvals, payment), tasks,
payment queue, notifications, dashboards and reports, audit export with chain verification. All reads run in the
caller's tenant transaction (RLS). Text that came from documents is flagged as untrusted."""

import dataclasses
from datetime import UTC, datetime
from decimal import Decimal

from core.models import last4
from services import cases as C
from services.queries import UNTRUSTED, iso
from services.runtime import AppError, Ctx
from workflow.definitions import DEPARTMENTS, SYSTEM, WORKFLOWS

CASE_COLS = ("case_id, document_id, workflow, state, department, owner, priority, due_at, title, class_confidence, supplier_id,"
             " amount, currency, recommendation, risk_flags, hold_reason, version, created_at, updated_at")


def _row(r: dict) -> dict:
    out = {k: str(v) if isinstance(v, Decimal) else v.isoformat() if hasattr(v, "isoformat") else v for k, v in r.items()}
    if "due_at" in r and r.get("due_at") and r["due_at"] < datetime.now(UTC) and r.get("state") not in _terminal(r):
        out["overdue"] = True
    return out


def _mask_bank(v):
    """Account numbers are shown as the last 4 digits only; the bank check itself runs in code on the full value."""
    import re
    if isinstance(v, dict):
        return {k: last4(x) if k == "number" and x else x for k, x in v.items()}
    if isinstance(v, str):
        return re.sub(r"\d{6,}", lambda m: "*" * (len(m[0]) - 4) + m[0][-4:], v)
    return v


def _masked(fields: dict | None) -> dict | None:
    if not fields:
        return fields
    out = {k: v for k, v in fields.items() if k != "text"}
    if "bank" in out:
        out["bank"] = _mask_bank(out["bank"])
    return out


def _segments(conn, document_id: str, limit: int = 400) -> dict:
    """Extracted text with its source location (page, box, and row/sheet/time where the format has one)."""
    from ingest.schema import ParsedDocument
    r = conn.execute("select parsed from document where document_id = %s", (document_id,)).fetchone()
    if not r or not r["parsed"]:
        return {"items": [], "truncated": False}
    segs = ParsedDocument.from_json(r["parsed"]).segments
    return {"items": [{"page": g.page, "text": g.text, "bbox": list(g.bbox), "conf": g.conf, "loc": g.loc} for g in segs[:limit]],
            "truncated": len(segs) > limit}


def _terminal(r):
    w = WORKFLOWS.get(r.get("workflow") or "")
    return w.terminal if w else ()


def list_cases(ctx: Ctx, state: str | None = None, workflow: str | None = None, department: str | None = None,
               q: str | None = None, mine: bool = False, open_only: bool = False, limit: int = 50, offset: int = 0) -> dict:
    where, args = [], []
    for col, val in (("state", state), ("workflow", workflow), ("department", department)):
        if val:
            where.append(f"{col} = %s")
            args.append(val)
    if mine:
        where.append("owner = %s")
        args.append(ctx.p.principal)
    if q:
        where.append("(case_id ilike %s or title ilike %s or supplier_id ilike %s)")
        args += [f"%{q}%"] * 3
    if open_only:
        terminal = sorted({s for w in WORKFLOWS.values() for s in w.terminal} | {"rejected"})
        where.append("not (state = any(%s))")
        args.append(terminal)
    sql = f"select {CASE_COLS} from case_file" + (" where " + " and ".join(where) if where else "") + \
          " order by case priority when 'critical' then 0 when 'high' then 1 when 'normal' then 2 else 3 end, due_at nulls last, case_id" \
          " limit %s offset %s"
    rows = ctx.conn.execute(sql, (*args, limit + 1, offset)).fetchall()
    return {"items": [_row(r) for r in rows[:limit]], "has_more": len(rows) > limit,
            "next_offset": offset + limit if len(rows) > limit else None}


def get_case(ctx: Ctx, case_id: str) -> dict:
    conn, p = ctx.conn, ctx.p
    case = C.load(conn, case_id)
    w = WORKFLOWS[case["workflow"]]
    doc = conn.execute("select document_id, filename, mime, page_count, source, ingested_by, received_at, doc_type, doc_type_confidence"
                       " from document where document_id = %s", (case["document_id"],)).fetchone()
    inv = conn.execute("select extraction, missing_fields from invoice where invoice_id = %s", (case["document_id"],)).fetchone()
    chk = C.latest_check(conn, case_id)
    form = C.latest_form(conn, case_id)
    actions = []
    for t in w.allowed(case["state"]):
        if t.by == SYSTEM:
            continue
        role_ok = t.by in p.scopes
        blocked = None if role_ok else f"Needs permission '{t.by}'."
        if role_ok:  # evaluate the same guards act() will (data-dependent ones excepted) so the UI can say why in advance
            try:
                with conn.transaction():
                    C.check_guards(conn, case, dataclasses.replace(t, guards=tuple(g for g in t.guards if g != "soft_only")), p, {})
            except AppError as e:
                blocked = str(e)
        actions.append({"action": t.action, "label": t.label, "needs_reason": t.reason, "permitted": role_ok and blocked is None,
                        "blocked_reason": blocked, "permission": t.by})
    timeline = conn.execute("select id, ts, actor, actor_kind, action, from_state, to_state, reason, data from case_event "
                            "where case_id = %s order by id", (case_id,)).fetchall()
    return {
        "case": _row(case), "workflow": {"name": w.name, "title": w.title, "department": DEPARTMENTS.get(w.department, w.department),
                                         "state_meaning": w.states.get(case["state"]), "states": w.states,
                                         "exit_conditions": w.exit_conditions, "required_checks": list(w.required_checks)},
        "actions": actions,
        "can_assign": C.can_assign(p, case), "assignees": C.assignees(conn, case) if C.can_assign(p, case) else [],
        "document": iso(doc, "received_at"),
        "segments": _segments(conn, case["document_id"]),
        "extraction": ({"fields": _masked(inv["extraction"]["fields"]),
                        "provenance": {k: ({**v, "value": _mask_bank(v.get("value"))} if k == "bank" and isinstance(v, dict) else v)
                                       for k, v in inv["extraction"]["provenance"].items()}, "low_confidence": inv["extraction"]["low_confidence"],
                        "missing_fields": inv["missing_fields"]} if inv else None),
        "effective_fields": _masked(C.effective_fields(conn, case)) if inv else None,
        "checks": _row(chk) if chk else None,
        "form": _row(form) if form else None,
        "corrections": [_row(r) for r in conn.execute("select field, old_value, new_value, actor, reason, ts from correction "
                                                     "where case_id = %s order by id", (case_id,))],
        "waivers": [_row(r) for r in conn.execute("select code, actor, reason, ts, revoked_at, revoked_reason from waiver where case_id = %s order by id", (case_id,))],
        "approvals": [_row(r) for r in conn.execute("select id, kind, decision, actor, reason, ts, revoked_at, revoked_reason, basis_hash "
                                                   "from approval where case_id = %s order by id", (case_id,))],
        "payments": [_row(r) for r in conn.execute("select * from payment where case_id = %s order by queued_at", (case_id,))],
        "tasks": [_row(r) for r in conn.execute("select * from task where case_id = %s order by task_id", (case_id,))],
        "agent_runs": [_row(r) for r in conn.execute("select run_id, agent, status, provider, steps, tokens_in, tokens_out, cost_usd,"
                                                    " started_at, finished_at from agent_run where case_id = %s order by started_at", (case_id,))],
        "timeline": [_row(r) for r in timeline],
        "untrusted_content": UNTRUSTED,
    }


def list_tasks(ctx: Ctx, department: str | None = None, status: str = "open", mine: bool = False, limit: int = 100) -> dict:
    where, args = ["t.status = %s"], [status]
    if department:
        where.append("t.department = %s")
        args.append(department)
    if mine:
        where.append("(t.assignee = %s or c.owner = %s)")
        args += [ctx.p.principal] * 2
    rows = ctx.conn.execute(
        "select t.task_id, t.case_id, t.kind, t.department, t.assignee, t.title, t.status, t.priority, t.due_at, t.created_at,"
        " c.state, c.workflow from task t join case_file c using (tenant_id, case_id) where " + " and ".join(where) +
        " order by case t.priority when 'critical' then 0 when 'high' then 1 else 2 end, t.due_at limit %s", (*args, limit)).fetchall()
    return {"items": [_row(r) for r in rows]}


def payment_queue(ctx: Ctx, status: str = "queued", limit: int = 200) -> dict:
    rows = ctx.conn.execute("select p.*, c.title, c.version from payment p join case_file c using (tenant_id, case_id) "
                            "where p.status = %s order by p.due_date nulls last, p.queued_at limit %s", (status, limit)).fetchall()
    total = sum((r["amount"] for r in rows), Decimal("0.00"))
    return {"items": [_row(r) for r in rows], "total": str(total),
            "note": "Audited invoices waiting for a person to release them in the payment system. This system never moves money."}


def notifications(ctx: Ctx, unread_only: bool = True, limit: int = 50) -> dict:
    who = [f"user:{ctx.p.principal}", f"role:{ctx.p.role}"]
    rows = ctx.conn.execute("select id, case_id, message, ts, read_at from notification where recipient = any(%s)" +
                            (" and read_at is null" if unread_only else "") + " order by id desc limit %s", (who, limit)).fetchall()
    return {"items": [_row(r) for r in rows]}


def mark_read(ctx: Ctx, ids: list[int]) -> dict:
    n = ctx.conn.execute("update notification set read_at = now() where id = any(%s) and read_at is null and recipient = any(%s)",
                         (ids, [f"user:{ctx.p.principal}", f"role:{ctx.p.role}"])).rowcount
    return {"marked": n}


def dashboard(ctx: Ctx) -> dict:
    """Counts for every role's dashboard in one read: queues by state/department, overdue, payments, risk."""
    conn = ctx.conn
    by_state = conn.execute("select workflow, state, count(*) as n from case_file group by 1, 2 order by 1, 2").fetchall()
    by_dept = conn.execute("select department, count(*) filter (where status = 'open') as open,"
                           " count(*) filter (where status = 'open' and due_at < now()) as overdue,"
                           " count(*) filter (where status = 'open' and priority = 'critical') as critical from task group by 1 order by 1").fetchall()
    pays = conn.execute("select status, count(*) as n, coalesce(sum(amount), 0) as amount from payment group by 1").fetchall()
    recs = conn.execute("select coalesce(recommendation, 'n/a') as recommendation, count(*) as n from case_file "
                        "where workflow = 'payment_request' group by 1").fetchall()
    risk = conn.execute("select unnest(risk_flags) as flag, count(*) as n from case_file group by 1 order by 2 desc").fetchall()
    recent = conn.execute(f"select {CASE_COLS} from case_file order by updated_at desc limit 8").fetchall()
    held = conn.execute("select count(*) as n from case_file where state = 'on_hold'").fetchone()["n"]
    return {"by_state": [dict(r) for r in by_state], "departments": [dict(r) for r in by_dept],
            "payments": [{**dict(r), "amount": str(r["amount"])} for r in pays], "recommendations": [dict(r) for r in recs],
            "risk_flags": [dict(r) for r in risk], "on_hold": held, "recent": [_row(r) for r in recent]}


def report(ctx: Ctx, kind: str) -> dict:
    """Tabular reports (also exported as XLSX): cases, exceptions, payments, approvals, ageing."""
    conn = ctx.conn
    if kind == "cases":
        rows = conn.execute(f"select {CASE_COLS} from case_file order by created_at").fetchall()
    elif kind == "exceptions":
        rows = conn.execute("select c.case_id, c.title, c.state, f->>'code' as code, f->>'severity' as severity, f->>'message' as message,"
                            " coalesce((f->>'waived')::boolean, false) as waived from case_file c join lateral (select findings from check_run r"
                            " where r.case_id = c.case_id order by run_no desc limit 1) r on true, jsonb_array_elements(r.findings) f"
                            " order by c.case_id").fetchall()
    elif kind == "payments":
        rows = conn.execute("select payment_id, case_id, kind, supplier_id, supplier_name, invoice_number, amount, currency, due_date,"
                            " status, audited, queued_at, decided_by, decided_at, reason from payment order by queued_at").fetchall()
    elif kind == "approvals":
        rows = conn.execute("select case_id, kind, decision, actor, reason, ts, revoked_at, revoked_reason from approval order by id").fetchall()
    elif kind == "ageing":
        rows = conn.execute("select department, state, count(*) as cases, min(created_at) as oldest,"
                            " count(*) filter (where due_at < now()) as overdue from case_file group by 1, 2 order by 1, 2").fetchall()
    else:
        raise AppError("VALIDATION_ERROR", "report must be one of cases, exceptions, payments, approvals, ageing.")
    return {"report": kind, "rows": [_row(r) for r in rows]}


def audit_export(ctx: Ctx, limit: int = 50_000) -> dict:
    """The tenant's audit trail and case history (the newest `limit` rows of each, oldest first) with an independent
    re-check of both complete hash chains."""
    conn = ctx.conn
    calls = conn.execute("select * from (select * from audit_event order by id desc limit %s) r order by id", (limit,)).fetchall()
    events = conn.execute("select * from (select * from case_event order by id desc limit %s) r order by id", (limit,)).fetchall()

    def check(table: str, expr: str) -> dict:
        """Recompute every row's hash with the trigger's formula, then check the rows form one linear chain: no two rows
        link to the same predecessor (a fork) and every predecessor exists (nothing removed from the middle)."""
        conn.execute("set local timezone = 'UTC'")
        r = conn.execute(f"""select count(*) as rows,
              count(*) filter (where hash <> encode(sha256(convert_to({expr}, 'UTF8')), 'hex')) as altered,
              min(id) filter (where hash <> encode(sha256(convert_to({expr}, 'UTF8')), 'hex')) as altered_at,
              (select count(*) from (select prev_hash from {table} group by prev_hash having count(*) > 1) f) as forks,
              (select min(id) from {table} t where exists (select 1 from {table} u where u.prev_hash = t.prev_hash and u.id <> t.id)) as fork_at,
              (select count(*) from {table} t where t.prev_hash <> repeat('0', 64)
                 and not exists (select 1 from {table} u where u.hash = t.prev_hash)) as gaps
            from {table}""").fetchone()
        ok = r["altered"] == 0 and r["forks"] == 0 and r["gaps"] == 0
        out = {"ok": ok, "rows": r["rows"]}
        if not ok:
            out |= {"altered_rows": r["altered"], "altered_at": r["altered_at"], "forks": r["forks"], "fork_at": r["fork_at"],
                    "missing_links": r["gaps"]}
        return out

    def check_calls():
        return check("audit_event", "prev_hash || '|' || tenant_id || '|' || ts::text || '|' || principal || '|' || action || '|' "
                                    "|| args_hash || '|' || result_code")

    def check_events():
        return check("case_event", "prev_hash || '|' || tenant_id || '|' || case_id || '|' || ts::text || '|' || actor || '|' || "
                                   "action || '|' || coalesce(from_state, '') || '|' || coalesce(to_state, '') || '|' || "
                                   "coalesce(reason, '') || '|' || data::text")
    chains = {"audit_chain": check_calls(), "case_event_chain": check_events()}
    return {"calls": [_row(r) for r in calls], "case_events": [_row(r) for r in events], "verification": chains,
            "exported_at": datetime.now(UTC).isoformat(),
            "truncated": len(calls) < chains["audit_chain"]["rows"] or len(events) < chains["case_event_chain"]["rows"]}
