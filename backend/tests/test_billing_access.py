from datetime import datetime, timedelta, timezone

from billing_access import TRIAL_GRACE_DAYS, billing_access_state


def test_trial_has_full_access_until_trial_ends():
    now = datetime(2026, 11, 1, tzinfo=timezone.utc)
    state = billing_access_state(
        {"billing_status": "trial", "trial_ends_at": (now + timedelta(days=1)).isoformat()},
        now,
    )

    assert state["status"] == "trial"
    assert state["access_restricted"] is False


def test_trial_end_date_infers_trial_status_when_status_is_missing():
    now = datetime(2026, 11, 1, tzinfo=timezone.utc)
    state = billing_access_state(
        {"trial_ends_at": (now - timedelta(days=1)).isoformat()},
        now,
    )

    assert state["status"] == "expired"
    assert state["access_restricted"] is False


def test_opt_in_trial_expires_without_grace_but_legacy_trials_are_unchanged():
    end = datetime(2026, 12, 15, 12, tzinfo=timezone.utc)
    company = {"billing_status": "trial", "trial_ends_at": end.isoformat(), "trial_requires_consent": True}
    assert billing_access_state(company, end - timedelta(seconds=1))["status"] == "trial"
    expired = billing_access_state(company, end)
    assert expired["status"] == "expired"
    assert expired["trial_choice_required"] is True
    assert expired["access_restricted"] is True
    assert expired["restricted_at"] == end.isoformat()
    company["billing_status"] = "expired"
    assert billing_access_state(company, end + timedelta(days=1))["trial_choice_required"] is True
    company["subscription_started_at"] = end.isoformat()
    assert billing_access_state(company, end + timedelta(days=1))["status"] == "active"


def test_expired_trial_keeps_full_access_during_seven_day_grace():
    now = datetime(2026, 11, 1, tzinfo=timezone.utc)
    ended = now - timedelta(days=3)
    state = billing_access_state(
        {"billing_status": "trial", "trial_ends_at": ended.isoformat()},
        now,
    )

    assert state["status"] == "expired"
    assert state["access_restricted"] is False
    assert state["grace_days_left"] == 4
    assert state["grace_period_days"] == TRIAL_GRACE_DAYS


def test_expired_trial_is_restricted_at_end_of_grace_period():
    ended = datetime(2026, 11, 1, tzinfo=timezone.utc)
    now = ended + timedelta(days=TRIAL_GRACE_DAYS)
    state = billing_access_state(
        {"billing_status": "expired", "trial_ends_at": ended.isoformat()},
        now,
    )

    assert state["access_restricted"] is True
    assert state["grace_days_left"] == 0


def test_paid_or_cancelled_company_is_not_restricted_by_trial_policy():
    now = datetime(2026, 11, 20, tzinfo=timezone.utc)
    for status in ("active", "cancelled", "past_due"):
        state = billing_access_state(
            {"billing_status": status, "trial_ends_at": "2026-10-01T00:00:00Z"},
            now,
        )
        assert state["access_restricted"] is False


def test_pending_payment_company_is_restricted_immediately():
    state = billing_access_state({"billing_status": "pending_payment"})

    assert state["status"] == "pending_payment"
    assert state["access_restricted"] is True
    assert state["grace_days_left"] == 0


def test_subscription_overdue_uses_invoice_date_not_old_trial_date():
    overdue = datetime(2026, 12, 11, 3, tzinfo=timezone.utc)
    company = {
        "billing_status": "active",
        "subscription_started_at": "2026-10-01T00:00:00Z",
        "trial_ends_at": "2026-01-01T00:00:00Z",
    }
    during_grace = billing_access_state(company, overdue + timedelta(days=6, hours=23), overdue)
    assert during_grace["status"] == "past_due"
    assert during_grace["grace_days_left"] == 1
    assert not during_grace["access_restricted"]
    restricted = billing_access_state(company, overdue + timedelta(days=7), overdue)
    assert restricted["access_restricted"]
    assert restricted["restricted_at"] == "2026-12-18T03:00:00+00:00"


def test_settled_subscription_does_not_inherit_stale_expired_status():
    now = datetime(2026, 12, 20, tzinfo=timezone.utc)
    state = billing_access_state({
        "billing_status": "expired", "subscription_started_at": "2026-10-01",
        "trial_ends_at": "2026-01-01", "expired_at": "2026-11-11",
    }, now)
    assert state["status"] == "active"
    assert not state["access_restricted"]
