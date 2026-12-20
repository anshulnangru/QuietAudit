"""The auditor's side of a case: hand-overs to and from the auditor never dead-end, reach the right person, and keep
separation of duties."""

import json

import pytest
from conftest import ingest_file
from test_case_flow import call, case_of, flow, human, pick  # noqa: F401 - shared helpers and fixture
from test_platform import api, login  # noqa: F401 - signed-in demo people


def act(svc, who, role, cid, action, **kw):
    from services import cases as C
    return call(svc, human(who, role), "read", C.act, case_id=cid, action=action, **kw)


def assign(svc, who, role, cid, user_id, **kw):
    from services import cases as C
    return call(svc, human(who, role), "read", C.assign, case_id=cid, user_id=user_id, **kw)


def waiting(svc, n):
    """A clean invoice, uploaded and processed up to the auditor."""
    from services import events
    path, ts = pick("clean_goods", n=n)
    cid = ingest_file(svc, "wwi", path, received_at=ts)["case_id"]
    events.drain(svc)
    assert case_of(svc, cid)[0]["state"] == "awaiting_audit"
    return cid


def rows(svc, sql, *args):
    from services.db import tenant_tx
    with tenant_tx(svc.settings.app_dsn, "wwi", svc.settings) as conn:
        return conn.execute(sql, args).fetchall()


def code(e):
    return e.value.code


def test_assigning_a_case_mid_step_does_not_stop_the_pipeline(flow, api):
    from services import events
    path, ts = pick("clean_goods", n=2)
    cid = ingest_file(flow, "wwi", path, received_at=ts)["case_id"]
    assert case_of(flow, cid)[0]["state"] == "received"
    assign(flow, "cleo", "ap_clerk", cid, "clerk")
    events.drain(flow)
    assert case_of(flow, cid)[0]["state"] == "awaiting_audit"


def test_returned_case_is_resubmitted_and_decided(flow):
    from services import events
    from services.runtime import AppError
    cid = waiting(flow, 3)
    act(flow, "aud", "auditor", cid, "audit_return", reason="Attach the delivery note reference")
    events.drain(flow)
    assert case_of(flow, cid)[0]["state"] == "exceptions"
    told = rows(flow, "select message from notification where case_id = %s and recipient = 'role:ap_clerk'", cid)
    assert any("Attach the delivery note reference" in r["message"] for r in told)

    with pytest.raises(AppError) as e:
        act(flow, "cleo", "ap_clerk", cid, "resubmit")
    assert code(e) == "VALIDATION_ERROR"  # the auditor needs an answer
    act(flow, "cleo", "ap_clerk", cid, "resubmit", reason="Delivery note DN-9 is on file")
    events.drain(flow)
    assert case_of(flow, cid)[0]["state"] == "awaiting_audit"
    ev = rows(flow, "select data from case_event where case_id = %s and action = 'pre_audit_done' order by id desc limit 1", cid)
    text = " ".join(ev[0]["data"]["summary"])
    assert "Attach the delivery note reference" in text and "Delivery note DN-9 is on file" in text

    with pytest.raises(AppError) as e:  # whoever resubmitted prepared the case
        act(flow, "cleo", "auditor", cid, "audit_approve")
    assert code(e) == "FORBIDDEN"
    act(flow, "aud", "auditor", cid, "audit_approve")
    events.drain(flow)
    assert case_of(flow, cid)[0]["state"] == "payment_queued"


def test_resubmitting_does_not_get_past_a_failed_check(flow):
    from services import events
    path, ts = pick("price_over_contract", n=1)
    cid = ingest_file(flow, "wwi", path, received_at=ts)["case_id"]
    events.drain(flow)
    act(flow, "cleo", "ap_clerk", cid, "resubmit", reason="looks fine to me")
    events.drain(flow)
    assert case_of(flow, cid)[0]["state"] == "exceptions"


def test_rejection_tells_the_clerks_why_and_is_final_for_the_auditor(flow):
    from services.runtime import AppError
    cid = waiting(flow, 4)
    with pytest.raises(AppError) as e:
        act(flow, "aud", "auditor", cid, "audit_reject")
    assert code(e) == "VALIDATION_ERROR"
    act(flow, "aud", "auditor", cid, "audit_reject", reason="Service was never ordered")
    assert case_of(flow, cid)[0]["state"] == "rejected"
    told = rows(flow, "select message from notification where case_id = %s and recipient = 'role:ap_clerk'", cid)
    assert any("Service was never ordered" in r["message"] for r in told)
    with pytest.raises(AppError) as e:  # a second auditor working from the old screen
        act(flow, "bea", "auditor", cid, "audit_approve")
    assert code(e) == "CONFLICT"


def test_assigning_a_case_for_audit(flow, api):
    from services.runtime import AppError
    cid = waiting(flow, 5)
    seen = login(api, "auditor").get(f"/v1/cases/{cid}").json()
    assert seen["can_assign"] and {"user_id": "auditor", "display_name": "Avery Auditor"} in seen["assignees"]
    assert "clerk" not in {a["user_id"] for a in seen["assignees"]}
    assert not login(api, "warehouse").get(f"/v1/cases/{cid}").json()["can_assign"]

    v = case_of(flow, cid)[0]["version"]
    assert assign(flow, "auditor", "auditor", cid, "auditor", version=v)["owner"] == "auditor"  # takes it themselves
    with pytest.raises(AppError) as e:  # a second person with the old screen does not silently take it over
        assign(flow, "cleo", "ap_clerk", cid, "auditor", version=v)
    assert code(e) == "CONFLICT"
    assign(flow, "cleo", "ap_clerk", cid, "auditor")  # or a clerk hands it over
    assert rows(flow, "select 1 from notification where case_id = %s and recipient = 'user:auditor'", cid)
    with pytest.raises(AppError) as e:
        assign(flow, "cleo", "ap_clerk", cid, "clerk")
    assert code(e) == "VALIDATION_ERROR"

    act(flow, "auditor", "auditor", cid, "audit_return", reason="Wrong cost centre")
    assert case_of(flow, cid)[0]["owner"] is None  # the auditor cannot do the clerk's step
    with pytest.raises(AppError) as e:
        assign(flow, "auditor", "auditor", cid, "auditor")
    assert code(e) == "FORBIDDEN"


def test_a_case_is_not_assigned_to_someone_who_prepared_it(flow, api):
    from services import events
    from services.runtime import AppError
    cid = waiting(flow, 6)
    act(flow, "aud", "auditor", cid, "audit_return", reason="check")
    act(flow, "auditor", "ap_clerk", cid, "resubmit", reason="done")  # worked on it in an earlier role
    events.drain(flow)
    with pytest.raises(AppError) as e:
        assign(flow, "cleo", "ap_clerk", cid, "auditor")
    assert code(e) == "VALIDATION_ERROR" and "prepared" in str(e.value)


@pytest.mark.parametrize("reply, kept", [
    ('{"summary": "All checks ran and nothing was found."}', "All checks ran and nothing was found."),
    ('{"summary": "This invoice is safe to pay."}', None),
    ("not json", None),
])
def test_pre_audit_narrative_is_plain_text_or_dropped(flow, monkeypatch, reply, kept):
    from agents import pre_audit
    from agents.llm import Reply
    from services.db import tenant_tx
    from psycopg import Rollback

    class Model:
        name = model = "scripted"

        def complete(self, *a, **kw):
            return Reply(reply, 1, 1, 0.0, "scripted", "scripted")
    monkeypatch.setattr("agents.runtime.make_provider", lambda tier="big": Model())
    path, ts = pick("clean_goods", n=5)
    case = case_of(flow, ingest_file(flow, "wwi", path, received_at=ts)["case_id"])[0]
    with tenant_tx(flow.settings.app_dsn, "wwi", flow.settings) as conn:
        out = pre_audit.run(conn, case)
        steps = conn.execute("select steps from agent_run where run_id = %s", (out["run_id"],)).fetchone()["steps"]
        assert out["narrative"] == kept
        if kept is None:
            assert "safe to pay" not in json.dumps(steps)
        raise Rollback()


def test_limited_audit_export_keeps_the_newest_rows_and_says_so(flow):
    from services import work
    everything = call(flow, human("aud", "auditor"), "audit", work.audit_export)
    assert not everything["truncated"] and len(everything["case_events"]) > 5
    newest = rows(flow, "select id from case_event order by id desc limit 5")
    out = call(flow, human("aud", "auditor"), "audit", work.audit_export, limit=5)
    assert out["truncated"] and [r["id"] for r in out["case_events"]] == sorted(r["id"] for r in newest)
    assert out["verification"]["case_event_chain"]["rows"] == len(everything["case_events"])  # still checks every row


def test_pre_audit_evidence_masks_corrected_bank_numbers(flow):
    from agents.pre_audit import evidence, summary
    from services.db import tenant_tx
    cid = waiting(flow, 7)
    act(flow, "cleo", "ap_clerk", cid, "correct", reason="misread", data={"field": "bank.number", "value": "9988776655"})
    with tenant_tx(flow.settings.app_dsn, "wwi", flow.settings) as conn:
        ev = evidence(conn, case_of(flow, cid)[0])
    assert "9988776655" not in json.dumps(ev, default=str) and "6655" in " ".join(summary(ev))
