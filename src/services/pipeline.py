"""The orchestrator: what the system does by itself when a case enters a state. One event type, `case.entered`,
handled once per (case, version) through the outbox (services/events.py):

  received        -> classify confidence check -> triage (person) or start verification
  verifying       -> verify (checks engine + class rules) -> fill forms -> exceptions | form review | next step
  pre_audit       -> pre-audit agent writes evidence and reasons -> awaiting_audit (a person decides)
  approved        -> payment queue entry marked audited (a person releases it; nothing moves money)
  any state       -> enabled customer-tool steps for (workflow, state)

If a step keeps failing, the event dies and the case goes on hold with the reason: never passed."""

import logging
import uuid
from datetime import date, timedelta
from decimal import Decimal

import psycopg

from core.models import last4
from extraction.case_class import TRIAGE_BELOW
from services import cases as C
from services import events, forms, verify

log = logging.getLogger("pipeline")


@events.handler("case.entered")
def on_entered(svc, conn, ev):
    case = C.load(conn, ev["case_id"], lock=True)
    if conn.execute("select 1 from event where case_id = %s and type = 'case.entered' and id > %s limit 1",
                    (case["case_id"], ev["id"])).fetchone():
        return  # the case moved on before this step ran; the newer state has its own event
    state = case["state"]
    if state == "received":
        if case["class_confidence"] < TRIAGE_BELOW:
            C.system_transition(conn, case, "needs_triage",
                                f"Type unclear (confidence {case['class_confidence']:.2f}); a person must classify it.")
        else:
            C.system_transition(conn, case, "start")
    elif state == "verifying":
        _verify(svc, conn, case, _trigger(conn, case))
    elif state == "pre_audit":
        from agents.pre_audit import run as pre_audit
        out = pre_audit(conn, case)
        C.system_transition(conn, case, "pre_audit_done", None, {"agent_run": out["run_id"], "summary": out["summary"],
                                                                "narrative": out["narrative"]})
    elif state == "approved" and C.wf(case).get("approved", "queue_payment"):
        _queue_payment(conn, case)
    _connector_steps(svc, conn, case)


def _trigger(conn, case) -> str:
    last = conn.execute("select action, actor from case_event where case_id = %s order by id desc limit 1", (case["case_id"],)).fetchone()
    return f"{last['action']} by {last['actor']}" if last else "start"


def _verify(svc, conn, case, trigger):
    check = verify.run(svc, conn, case, trigger)
    form = forms.fill(conn, case, check)
    open_ = C.open_findings(check)
    if open_:
        codes = sorted({f["code"] for f in open_})
        C.system_transition(conn, case, "verified_exceptions", f"Open findings: {', '.join(codes)}", {"run_no": check["run_no"]})
    elif check["checks_not_performed"]:
        C.system_transition(conn, case, "verified_exceptions", "Some checks could not be performed", {"run_no": check["run_no"]})
    elif form is not None and form["status"] == "needs_review":
        C.system_transition(conn, case, "verified_needs_review", "Form fields read with low confidence", {"run_no": check["run_no"]})
    else:
        C.system_transition(conn, case, "verified_clean", None, {"run_no": check["run_no"]})


def _queue_payment(conn, case):
    fields = C.effective_fields(conn, case)
    appr = C.live_approval(conn, case["case_id"], "audit")
    if appr is None:  # cannot happen through the workflow guards; refuse rather than queue an unaudited payment
        C.system_transition(conn, case, "payment_blocked", "No valid audit approval; not queued.")
        return
    kind = "credit" if case["workflow"] == "return" else "invoice"
    missing = [k for k in ("total", "invoice_number", "currency") if fields.get(k) in (None, "")] + \
        ([] if case["supplier_id"] else ["supplier"])
    if missing:  # never queue a payment with a default amount or a made-up invoice number
        C.system_transition(conn, case, "payment_blocked", f"Not queued: missing {', '.join(missing)}. Correct the case first.")
        return
    total = Decimal(str(fields["total"]))
    try:
        due = date.fromisoformat(str(fields["invoice_date"])) + timedelta(days=int(fields.get("payment_terms_days") or 0))
    except (KeyError, ValueError, TypeError):
        due = None
    num = str((fields.get("bank") or {}).get("number") or "")
    try:
        with conn.transaction():  # savepoint: a duplicate-payment refusal must not abort the handler
            conn.execute(
                "insert into payment (tenant_id, payment_id, case_id, kind, supplier_id, supplier_name, invoice_number, amount,"
                " currency, due_date, bank_masked, status, audited, approval_id) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'queued',true,%s)",
                (case["tenant_id"], f"PAY-{uuid.uuid4().hex[:10].upper()}", case["case_id"], kind, case["supplier_id"],
                 fields.get("supplier_name"), str(fields["invoice_number"]), -total if kind == "credit" else total,
                 fields["currency"], due, last4(num), appr["id"]))
    except psycopg.errors.UniqueViolation:
        C.system_transition(conn, case, "payment_blocked",
                            "A live payment already exists for this supplier and invoice number: not queued twice.")
        return
    C.system_transition(conn, case, "queue_payment", None, {"amount": str(total), "kind": kind})


def _connector_steps(svc, conn, case):
    from integrations.connectors import run_steps_for
    run_steps_for(svc, conn, case)


def _on_dead(svc, conn, ev, err):
    """A step failed MAX_ATTEMPTS times: put the case on hold with the reason (never pass it)."""
    if not ev["case_id"]:
        return
    case = C.load(conn, ev["case_id"], lock=True)
    t = C.wf(case).get(case["state"], "step_failed")
    reason = f"Step '{case['state']}' failed {ev['attempts']} times: {err}. Fix the cause and press Retry."
    if t is not None:
        C.system_transition(conn, case, "step_failed", reason)
    else:
        conn.execute("update case_file set hold_reason = %s where case_id = %s", (reason, case["case_id"]))
        C.notify(conn, case["tenant_id"], "role:admin", case["case_id"], reason)


events.on_dead = _on_dead
