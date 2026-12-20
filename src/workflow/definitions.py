"""Every department workflow as a declared state machine: states, the only allowed transitions, who may take each
one, which checks are required and when a case may leave. The case service (services/cases.py) refuses anything
not declared here; nothing else in the code decides which state follows which.

`by` is either "system" (only the pipeline may take it) or a permission (services/rbac.py). `guards` name rules
the case service enforces before the transition (separation of duties, open findings, ...)."""

from dataclasses import dataclass, field

# Permissions (granted to roles in services/rbac.py)
WORK, TICKET, WAIVE, REOPEN, AUDIT, RELEASE, PO_APPROVE, CLOSE = (
    "case.work", "ticket.work", "finding.waive", "case.reopen", "audit.decide", "payment.release", "po.approve", "ticket.close")
SYSTEM = "system"


@dataclass(frozen=True)
class T:
    action: str
    src: tuple[str, ...]
    dst: str
    by: str
    reason: bool = False               # a written reason is required
    guards: tuple[str, ...] = ()
    label: str = ""                    # button text in the UI


@dataclass(frozen=True)
class Workflow:
    name: str
    title: str
    department: str
    owner_role: str
    sla_hours: int
    priority: str
    states: dict[str, str]             # state -> plain-language meaning
    terminal: frozenset[str]
    transitions: tuple[T, ...]
    required_checks: tuple[str, ...] = ()
    exit_conditions: dict[str, str] = field(default_factory=dict)
    kind: str = "document"   # document (a supplier document checked by the engine) | ticket (an operational issue) | other

    def allowed(self, state: str) -> list[T]:
        return [t for t in self.transitions if state in t.src]

    def get(self, state: str, action: str) -> T | None:
        return next((t for t in self.transitions if t.action == action and state in t.src), None)


OPEN_COMMON = ("verifying", "exceptions", "disputed", "form_review", "pre_audit", "awaiting_audit", "on_hold",
               "awaiting_goods", "awaiting_approval", "open", "in_progress")

# Shared front of every workflow: received -> (triage) -> verifying, plus "hold and explain" when a step fails.
FRONT = (
    T("start", ("received",), "verifying", SYSTEM),
    T("needs_triage", ("received", "verifying"), "triage", SYSTEM),
    T("step_failed", ("received", "verifying", "pre_audit"), "on_hold", SYSTEM),
    T("retry", ("on_hold",), "verifying", WORK, label="Retry now"),
    T("reclassify", ("triage", "exceptions", "open", "on_hold"), "verifying", WORK, reason=True, label="Change type"),
)

# The answer to an auditor's return, or a retry when a source that was down is back. The checks run again, so a real
# finding still holds the case.
RESUBMIT = T("resubmit", ("exceptions",), "verifying", WORK, reason=True, label="Check again and resubmit")

INVOICE_CHECKS = ("DUPLICATE_EXACT", "DUPLICATE_SUSPECT", "SANCTIONS_HIT", "SANCTIONS_POSSIBLE", "UNKNOWN_SUPPLIER",
                  "NO_PO", "QTY_OVER_RECEIVED", "PRICE_OVER_CONTRACT", "ARITHMETIC_ERROR", "CONTRACT_EXPIRED",
                  "PAYMENT_TERMS_MISMATCH", "BANK_DETAILS_CHANGED", "SUSPICIOUS_CONTENT", "MISSING_DATA",
                  "REFERENCE_UNAVAILABLE", "DOCUMENT_TAMPER_RISK")

PAYMENT_REQUEST = Workflow(
    name="payment_request", title="Supplier invoice (payment request)", department="accounts_payable",
    owner_role="ap_clerk", sla_hours=72, priority="normal",
    states={
        "received": "Document arrived; checks not started.",
        "triage": "Type unclear: a person must say what this is.",
        "verifying": "Checks are running against PO, goods received, contract, prices, arithmetic and terms.",
        "exceptions": "A check failed or the auditor returned it. Correct, resubmit, dispute, waive (manager) or reject.",
        "disputed": "Price or quantity disputed with the supplier; waiting for a credit note or corrected invoice.",
        "form_review": "Checks passed; some form fields were read with low confidence and need a person to confirm.",
        "pre_audit": "The pre-audit agent is writing its evidence summary.",
        "awaiting_audit": "Ready for an auditor to approve, reject or return.",
        "approved": "Auditor approved.",
        "payment_queued": "In the payment queue, marked as audited. A person must release it.",
        "payment_released": "A person released the payment in the payment system.",
        "rejected": "Rejected with a reason. A manager can reopen it.",
        "on_hold": "A step could not finish (service down or data missing). Nothing was passed; see the reason.",
    },
    terminal=frozenset({"payment_released"}),
    required_checks=INVOICE_CHECKS,
    transitions=FRONT + (
        T("verified_exceptions", ("verifying",), "exceptions", SYSTEM),
        T("verified_needs_review", ("verifying",), "form_review", SYSTEM),
        T("verified_clean", ("verifying",), "pre_audit", SYSTEM),
        T("pre_audit_done", ("pre_audit",), "awaiting_audit", SYSTEM),
        T("correct", OPEN_COMMON + ("approved", "payment_queued", "triage"), "verifying", WORK, reason=True,
          label="Correct a field"),
        RESUBMIT,
        T("dispute", ("exceptions",), "disputed", WORK, reason=True, label="Dispute with supplier"),
        T("resolve_dispute", ("disputed",), "verifying", WORK, reason=True, label="Dispute resolved"),
        T("waive", ("exceptions",), "verifying", WAIVE, reason=True, guards=("soft_only",), label="Waive finding"),
        T("confirm_form", ("form_review",), "pre_audit", WORK, guards=("form_complete",), label="Confirm form"),
        T("reject", ("exceptions", "disputed", "form_review", "triage", "on_hold"), "rejected", WORK, reason=True,
          label="Reject"),
        T("audit_approve", ("awaiting_audit",), "approved", AUDIT, guards=("human", "sod_audit", "clean", "fresh_checks"),
          label="Approve"),
        T("audit_reject", ("awaiting_audit",), "rejected", AUDIT, reason=True, guards=("human",), label="Reject"),
        T("audit_return", ("awaiting_audit",), "exceptions", AUDIT, reason=True, guards=("human",), label="Return to clerk"),
        T("queue_payment", ("approved",), "payment_queued", SYSTEM),
        T("payment_blocked", ("approved",), "exceptions", SYSTEM),
        T("release_payment", ("payment_queued",), "payment_released", RELEASE,
          guards=("human", "sod_release", "approval_valid"), label="Mark released"),
        T("reject_payment", ("payment_queued",), "exceptions", RELEASE, reason=True, guards=("human",),
          label="Reject payment"),
        T("reopen", ("rejected",), "verifying", REOPEN, reason=True, label="Reopen"),
    ),
    exit_conditions={
        "awaiting_audit": "No open findings (or only soft findings waived by a manager), every required check performed, "
                          "form complete, pre-audit written.",
        "approved": "A human auditor who did not correct, waive or dispute on this case approved it, on the current checks.",
        "payment_released": "A human with payment rights, who is not the approving auditor, released it while the "
                            "approval was still valid.",
    })

RETURN = Workflow(
    name="return", title="Return or credit note", department="accounts_payable", owner_role="ap_clerk",
    sla_hours=120, priority="normal",
    states={
        "received": "Document arrived.", "triage": "Type unclear: a person must say what this is.",
        "verifying": "Checking the original invoice or PO line, quantities against goods received, and arithmetic.",
        "exceptions": "A check failed or the auditor returned it. Correct, resubmit, reject or (manager) waive.",
        "awaiting_goods": "Warehouse must confirm the returned goods arrived (or that none are expected).",
        "pre_audit": "The pre-audit agent is writing its evidence summary.",
        "awaiting_audit": "Ready for an auditor.", "approved": "Auditor approved.",
        "payment_queued": "Credit queued against the supplier's balance. A person must apply it.",
        "payment_released": "Credit applied by a person.", "rejected": "Rejected with a reason.",
        "on_hold": "A step could not finish; see the reason.",
    },
    terminal=frozenset({"payment_released"}),
    required_checks=("UNKNOWN_SUPPLIER", "SANCTIONS_HIT", "ARITHMETIC_ERROR", "ORIGINAL_NOT_FOUND", "RETURN_QTY_OVER_RECEIVED",
                     "MISSING_DATA", "REFERENCE_UNAVAILABLE", "SUSPICIOUS_CONTENT"),
    transitions=FRONT + (
        T("verified_exceptions", ("verifying",), "exceptions", SYSTEM),
        T("verified_clean", ("verifying",), "awaiting_goods", SYSTEM),
        T("verified_needs_review", ("verifying",), "awaiting_goods", SYSTEM),
        T("goods_confirmed", ("awaiting_goods",), "pre_audit", TICKET, label="Goods received back"),
        T("pre_audit_done", ("pre_audit",), "awaiting_audit", SYSTEM),
        T("correct", OPEN_COMMON + ("approved", "payment_queued", "triage"), "verifying", WORK, reason=True,
          label="Correct a field"),
        RESUBMIT,
        T("waive", ("exceptions",), "verifying", WAIVE, reason=True, guards=("soft_only",), label="Waive finding"),
        T("reject", ("exceptions", "awaiting_goods", "triage", "on_hold"), "rejected", WORK, reason=True, label="Reject"),
        T("audit_approve", ("awaiting_audit",), "approved", AUDIT, guards=("human", "sod_audit", "clean", "fresh_checks"),
          label="Approve"),
        T("audit_reject", ("awaiting_audit",), "rejected", AUDIT, reason=True, guards=("human",), label="Reject"),
        T("audit_return", ("awaiting_audit",), "exceptions", AUDIT, reason=True, guards=("human",), label="Return to clerk"),
        T("queue_payment", ("approved",), "payment_queued", SYSTEM),
        T("payment_blocked", ("approved",), "exceptions", SYSTEM),
        T("release_payment", ("payment_queued",), "payment_released", RELEASE,
          guards=("human", "sod_release", "approval_valid"), label="Mark credit applied"),
        T("reject_payment", ("payment_queued",), "exceptions", RELEASE, reason=True, guards=("human",), label="Reject credit"),
        T("reopen", ("rejected",), "verifying", REOPEN, reason=True, label="Reopen"),
    ),
    exit_conditions={"awaiting_audit": "Checks clean or waived and the warehouse confirmed the goods.",
                     "approved": "Human auditor, separation of duties, current checks."})

PURCHASE_ORDER = Workflow(
    name="purchase_order", title="Purchase order request", department="procurement", owner_role="dept_staff",
    sla_hours=48, priority="normal",
    states={
        "received": "Document arrived.", "triage": "Type unclear: a person must say what this is.",
        "verifying": "Checking supplier (onboarded, sanctions), contract status and prices against contract.",
        "exceptions": "A check failed. Correct, reject or (manager) waive.",
        "awaiting_approval": "A manager who did not prepare it must approve or reject.",
        "approved": "Approved: the PO may be issued in the ERP.", "rejected": "Rejected with a reason.",
        "on_hold": "A step could not finish; see the reason.",
    },
    terminal=frozenset({"approved"}),
    required_checks=("UNKNOWN_SUPPLIER", "SANCTIONS_HIT", "SANCTIONS_POSSIBLE", "CONTRACT_EXPIRED", "PRICE_OVER_CONTRACT",
                     "ARITHMETIC_ERROR", "MISSING_DATA", "REFERENCE_UNAVAILABLE"),
    transitions=FRONT + (
        T("verified_exceptions", ("verifying",), "exceptions", SYSTEM),
        T("verified_clean", ("verifying",), "awaiting_approval", SYSTEM),
        T("verified_needs_review", ("verifying",), "awaiting_approval", SYSTEM),
        T("correct", OPEN_COMMON + ("triage",), "verifying", WORK, reason=True, label="Correct a field"),
        T("waive", ("exceptions",), "verifying", WAIVE, reason=True, guards=("soft_only",), label="Waive finding"),
        T("po_approve", ("awaiting_approval",), "approved", PO_APPROVE, guards=("human", "sod_audit", "clean", "fresh_checks"),
          label="Approve PO"),
        T("reject", ("exceptions", "awaiting_approval", "triage", "on_hold"), "rejected", WORK, reason=True, label="Reject"),
        T("reopen", ("rejected",), "verifying", REOPEN, reason=True, label="Reopen"),
    ),
    exit_conditions={"approved": "Checks clean or waived; approved by a human manager who did not prepare or correct it."})


def _ticket(name, title, department, sla_hours, priority, close_by, extra_states=None):
    """Operational issues (stuck stock, errors, hazards): enrich with ERP facts, route, work, resolve, close."""
    return Workflow(
        kind="ticket", name=name, title=title, department=department, owner_role="dept_staff", sla_hours=sla_hours, priority=priority,
        states={"received": "Message arrived.", "triage": "Type unclear: a person must say what this is.",
                "verifying": "Looking up the POs and stock items it mentions.",
                "open": f"Waiting for {department.replace('_', ' ')} to pick it up.",
                "in_progress": "Someone is working on it.", "resolved": "Resolution written; waiting to be closed.",
                "closed": "Closed.", "on_hold": "A step could not finish; see the reason.", **(extra_states or {})},
        terminal=frozenset({"closed"}),
        required_checks=("REFERENCE_LOOKUP",),
        transitions=FRONT + (
            T("verified_clean", ("verifying",), "open", SYSTEM),
            T("verified_exceptions", ("verifying",), "open", SYSTEM),
            T("verified_needs_review", ("verifying",), "open", SYSTEM),
            T("pick_up", ("open",), "in_progress", TICKET, label="Start work"),
            T("resolve", ("open", "in_progress"), "resolved", TICKET, reason=True, label="Mark resolved"),
            T("close", ("resolved",), "closed", close_by, guards=(("sod_close",) if close_by == CLOSE else ()), label="Close"),
            T("reopen", ("resolved", "closed"), "in_progress", TICKET if close_by != CLOSE else REOPEN, reason=True,
              label="Reopen"),
            T("correct", ("open", "in_progress", "triage", "on_hold"), "verifying", WORK, reason=True, label="Correct a field"),
        ),
        exit_conditions={"closed": "A resolution is written" + (
            "; a manager who did not resolve it closes it." if close_by == CLOSE else ".")})


STUCK_STOCK = _ticket("stuck_stock", "Stuck or backordered stock", "warehouse", 48, "high", TICKET)
ERROR = _ticket("error", "Reported error", "finance_ops", 72, "normal", TICKET)
HAZARD = _ticket("hazard", "Safety hazard", "safety", 4, "critical", CLOSE)

OTHER = Workflow(
    kind="other", name="other", title="Other / unclassified", department="triage", owner_role="ap_clerk", sla_hours=120, priority="low",
    states={"received": "Document arrived.", "verifying": "Recording it.",
            "triage": "A person must say what this is, or file it.", "filed": "Filed for reference; no action needed.",
            "on_hold": "A step could not finish; see the reason."},
    terminal=frozenset({"filed"}),
    transitions=FRONT + (
        T("verified_clean", ("verifying",), "filed", SYSTEM),
        T("verified_exceptions", ("verifying",), "triage", SYSTEM),
        T("verified_needs_review", ("verifying",), "triage", SYSTEM),
        T("file", ("triage",), "filed", WORK, reason=True, label="File, no action"),
        T("reopen", ("filed",), "triage", WORK, reason=True, label="Reopen"),
    ))

WORKFLOWS: dict[str, Workflow] = {w.name: w for w in (PAYMENT_REQUEST, RETURN, PURCHASE_ORDER, STUCK_STOCK, ERROR, HAZARD, OTHER)}
CLASSES = tuple(WORKFLOWS)
DEPARTMENTS = {"accounts_payable": "Accounts payable", "procurement": "Procurement", "warehouse": "Warehouse",
               "finance_ops": "Finance operations", "safety": "Health & safety", "triage": "Triage", "audit": "Audit",
               "payments": "Payments"}
