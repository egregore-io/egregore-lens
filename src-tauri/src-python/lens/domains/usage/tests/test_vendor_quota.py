"""No live vendor or native CLI. Responses and credentials in these tests are synthetic."""
import json
from types import SimpleNamespace
from uuid import uuid4

import pytest

from lens.domains.usage import vendor_quota as vendor
from lens.domains.usage.readers import UsageUnavailable


def credential(provider, **fields):
    return SimpleNamespace(**{
        "provider": provider, "slot": 2, "access_token": "test-token",
        "account_id": "bound-account", "project_id": "bound-project", **fields,
    })


@pytest.fixture
def wire(monkeypatch):
    calls, responses = [], []
    def request(method, url, headers, body=None):
        calls.append((method, url, dict(headers), body))
        response = responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response
    monkeypatch.setattr(vendor, "_request", request)
    monkeypatch.setattr(vendor.time, "time", lambda: 1700000000)
    return calls, responses


def result(body, status=200, backoff=None):
    return status, backoff, json.dumps(body).encode()


def test_claude_selects_active_fable_and_omits_dollar_and_private_fields(wire):
    calls, responses = wire
    responses.append(result({
        "five_hour": {"utilization":0},
        "seven_day": {"utilization":40,"resets_at":"2030-01-01T00:00:00Z"},
        "seven_day_sonnet":{"utilization":20},
        "iguana_necktie":{"utilization":30, "used_dollars":2},
        "limits":[{"kind":"weekly_scoped", "scope":{"model":{"display_name":"Fable 5"}}, "percent":49},
                  {"kind":"weekly_scoped", "scope":{"model":{"display_name":"Fable"}}, "percent":12, "is_active":True}],
        "account":"secret-identity",
    }))
    reading = vendor.read_quota("claude", credential("claude"))
    assert reading.auth_state == "ok"
    assert [(w.key, w.percent_left, w.weekly) for w in reading.windows] == [
        ("five_hour",100,False),("seven_day",60,True),("seven_day_sonnet",80,False),("seven_day_fable",88,False)]
    assert reading.windows[1].resets_at == 1893456000
    assert "secret-identity" not in reading.model_dump_json()
    method, url, headers, body = calls[0]
    assert (method,url,body) == ("GET","https://api.anthropic.com/api/oauth/usage",None)
    assert headers["anthropic-beta"] == "oauth-2025-04-20"
    assert headers["Authorization"] == "Bearer test-token"


def test_google_projects_allowlisted_groups_and_windows_with_private_ids_removed(wire):
    calls, responses = wire
    responses.append(result({"groups":[{"displayName":"Gemini Pro","buckets":[
        {"bucketId":"opaque-identity", "window":"weekly","remainingFraction":0.25,"resetTime":"2030-01-01T00:00:00Z"},
        {"window":"5h","remainingFraction":0},
        {"window":"weekly","remainingFraction":1,"disabled":True},
    ]},{"displayName":"private@example.test","buckets":[{"window":"daily","remainingFraction":1}]}]}))
    reading = vendor.read_quota("agy", credential("agy"))
    assert [(w.percent_left,w.weekly) for w in reading.windows] == [(25,True),(0,False),(100,False)]
    assert "Gemini" in reading.windows[0].label
    assert reading.windows[0].resets_at == 1893456000
    for value in ("opaque-identity","private@","bound-project","test-token"):
        assert value not in reading.model_dump_json()
    method,url,headers,body = calls[0]
    assert (method,url) == ("POST","https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary")
    assert json.loads(body) == {"project":"bound-project"}
    assert headers["Authorization"] == "Bearer test-token"


def test_codex_real_bank_and_both_windows_are_account_bound(wire):
    calls, responses = wire
    responses.extend([result({"rate_limit":{
        "primary_window":{"used_percent":25,"limit_window_seconds":18000,"reset_after_seconds":45},
        "secondary_window":{"used_percent":90,"limit_window_seconds":604800,"reset_at":1800000000}},
        "plan_type":"pro","credits":{"balance":700}, "rate_limit_reset_credits":{"available_count":2}}),
        result({"available_count":2,"applicable_available_count":1,
                "credits":[{"id":"private-credit-id","status":"available","reset_type":"codex_rate_limits","expires_at":"2030-01-01T00:00:00Z"}]})])
    reading = vendor.read_quota("codex", credential("codex"))
    assert [(w.percent_left,w.weekly,w.resets_at) for w in reading.windows] == [(75,False,1700000045),(10,True,1800000000)]
    assert reading.reset_credits.model_dump() == {"available_count":2,"applicable_count":1,"expires_at":[1893456000]}
    assert reading.plan == "pro" and "private-credit-id" not in reading.model_dump_json()
    assert [url for _,url,_,_ in calls] == ["https://chatgpt.com/backend-api/wham/usage","https://chatgpt.com/backend-api/wham/rate-limit-reset-credits"]
    assert all(h["ChatGPT-Account-Id"] == "bound-account" and h["Authorization"] == "Bearer test-token" for _,_,h,_ in calls)


def test_codex_missing_reset_bank_never_substitutes_dollar_balance(wire):
    calls,responses = wire
    responses.extend([result({"credits":{"balance":"99.00"}, "rate_limit":{"primary_window":{"used_percent":22}}}),result({},404)])
    assert vendor.read_quota("codex",credential("codex")).reset_credits is None
    assert all(method == "GET" for method,*_ in calls)


@pytest.mark.parametrize("provider,payload", [("claude",{}),("agy",{"groups":[]}),("glm",{"success":False}),("opencode-go",{})])
def test_empty_vendor_success_does_not_replace_last_known(provider,payload,wire):
    wire[1].append(result(payload))
    with pytest.raises(UsageUnavailable):
        vendor.read_quota(provider,credential(provider))


@pytest.mark.parametrize("provider,payload,expected",[
    ("glm",{"data":{"level":"pro","limits":[{"type":"TOKENS_LIMIT","unit":6,"number":1,"percentage":30}]}}, "test-token"),
    ("opencode-go",{"usage":{"rolling":{"percent":30}}}, "Bearer test-token"),
])
def test_api_key_read_uses_only_selected_vendor(provider,payload,expected,wire):
    calls,responses = wire
    responses.append(result(payload))
    assert vendor.read_quota(provider,credential(provider)).windows[0].percent_left == 70
    assert calls[0][2]["Authorization"] == expected


@pytest.mark.parametrize("provider,cred",[
    ("agy",credential("claude")),("agy",credential("agy",project_id="")),
    ("codex",credential("codex",account_id=None)),("codex",credential("codex",account_id="x\r\nX: y")),
])
def test_reads_refuse_cross_binding_or_missing_identity_without_io(provider,cred,wire):
    assert vendor.read_quota(provider,cred).auth_state == "no_access"
    assert wire[0] == []


@pytest.mark.parametrize("status,expected",[(401,"expired"),(403,"no_access")])
def test_read_auth_errors_omit_vendor_body(wire,status,expected):
    wire[1].append(result({"message":"sensitive"},status))
    reading = vendor.read_quota("claude",credential("claude"))
    assert reading.auth_state == expected and "sensitive" not in reading.model_dump_json()


def test_retry_after_receipt_and_redacted_error(wire):
    wire[1].append(result({"message":"secret"},429,"500"))
    with pytest.raises(UsageUnavailable) as failure:
        vendor.read_quota("agy",credential("agy"))
    assert failure.value.retry_after == 500 and "secret" not in str(failure.value)


@pytest.mark.parametrize("code",["reset","already_redeemed"])
def test_consume_posts_exactly_once_to_bound_account(code,wire):
    calls,responses = wire
    request_id = str(uuid4())
    responses.append(result({"code":code,"unknown":"private-id"}))
    assert vendor.consume_credit(credential("codex"),request_id) == code
    assert len(calls) == 1
    method,url,h,body = calls[0]
    assert (method,url)==("POST","https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume")
    assert h["ChatGPT-Account-Id"] == "bound-account"
    assert json.loads(body)=={"redeem_request_id":request_id}


@pytest.mark.parametrize("response",[result({"code":"private-code"}),result({"message":"secret"},500),result({},302),TimeoutError("secret")])
def test_ambiguous_spend_has_no_automatic_retry_or_diagnostics(response,wire):
    wire[1].append(response)
    with pytest.raises(UsageUnavailable) as failure:
        vendor.consume_credit(credential("codex"),str(uuid4()))
    assert len(wire[0]) == 1 and "secret" not in str(failure.value)
    assert failure.value.__context__ is None


@pytest.mark.parametrize("cred,rid",[(credential("agy"),str(uuid4())),(credential("codex",account_id=None),str(uuid4())),(credential("codex"),"not-an-id")])
def test_rejects_unbound_spend_before_transport(cred,rid,wire):
    with pytest.raises(vendor.RedemptionRefused):
        vendor.consume_credit(cred,rid)
    assert not wire[0]


def test_partial_google_summary_merges_only_missing_pools_from_fixed_hosts(wire):
    calls, responses = wire
    def group(name, bucket, fraction):
        return {"displayName": name, "buckets":[{"bucketId": bucket,"window":"weekly","remainingFraction":fraction}]}
    third_party = group("Claude and GPT models","3p-weekly",0.12)
    responses.extend([result({"groups":[third_party]}), result({"groups":[group("Claude and GPT models","3p-weekly",0.99)]}),
                      result({"groups":[third_party,group("Gemini Models","gemini-weekly","30%")]})])
    row = vendor.read_quota("agy",credential("agy"))
    assert [(w.label,w.percent_left) for w in row.windows] == [("Claude and GPT Weekly",12),("Gemini Weekly",30)]
    assert [call[1] for call in calls] == [
        "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
        "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary",
        "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
    ]


def test_codex_explicit_zero_in_usage_cannot_be_overridden_by_bank(wire):
    wire[1].extend([result({"rate_limit_reset_credits":{"available_count":1,"applicable_available_count":0}}),
                    result({"available_count":1,"applicable_available_count":1})])
    credits = vendor.read_quota("codex",credential("codex")).reset_credits
    assert credits.available_count == 1 and credits.applicable_count == 0


def test_bank_uses_real_usage_counts_and_expiries_without_inventing_applicability(wire):
    wire[1].extend([result({"rate_limit_reset_credits":{"available_count":2}}),result({},404)])
    assert vendor.read_quota("codex",credential("codex")).reset_credits.model_dump() == {
        "available_count": 2, "applicable_count": None, "expires_at":[]}


def test_redirect_cannot_forward_bearer_and_ignores_proxy_and_tls_logging(monkeypatch, tmp_path):
    calls = []
    class FakeHTTPS:
        def __init__(self, host, timeout, context=None):
            assert context is not None and context.keylog_filename is None and context.check_hostname
            calls.append(host)
        def set_debuglevel(self, level):
            assert level == 0
        def request(self, method, path, *, body, headers):
            assert path == "/api/oauth/usage" and headers["Authorization"] == "Bearer test-token"
        def getresponse(self):
            return SimpleNamespace(status=302, getheader=lambda _: None)
        def close(self):
            pass
    monkeypatch.setenv("SSLKEYLOGFILE", str(tmp_path / "private-tls-keys"))
    monkeypatch.setenv("HTTPS_PROXY","https://ineligible.example.test")
    monkeypatch.setattr(vendor.http.client,"HTTPSConnection",FakeHTTPS)
    with pytest.raises(UsageUnavailable):
        vendor.read_quota("claude",credential("claude"))
    assert calls == ["api.anthropic.com"]
    assert not (tmp_path / "private-tls-keys").exists()


def test_http_error_during_consume_returns_only_safe_refusal(wire):
    wire[1].append(result({"message":"bound-account-private"},403))
    with pytest.raises(vendor.RedemptionRefused) as exc:
        vendor.consume_credit(credential("codex"),str(uuid4()))
    assert "bound-account" not in str(exc.value)
    assert len(wire[0]) == 1


@pytest.mark.parametrize("method,url",[
    ("POST","http://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume"),
    ("POST","https://chatgpt.com.backend.invalid/backend-api/wham/rate-limit-reset-credits/consume"),
    ("GET","https://chatgpt.com/backend-api/arbitrary"),
    ("GET","https://api.anthropic.com/api/oauth/usage?next=other"),
])
def test_transport_accepts_only_fixed_https_method_and_path_pairs(monkeypatch,method,url):
    monkeypatch.setattr(vendor.http.client, "HTTPSConnection", lambda *a, **kw: pytest.fail("Invalid destination reached TLS"))
    with pytest.raises(UsageUnavailable):
        vendor._request(method,url,{})


def test_actual_vendor_body_is_bounded_before_decode_or_snapshot(monkeypatch):
    read_sizes = []
    def read(size):
        read_sizes.append(size)
        return b"x"*size
    class FakeHTTPS:
        def __init__(self,*args,**kwargs): pass
        def set_debuglevel(self,level): assert level == 0
        def request(self,*args,**kwargs): pass
        def close(self): pass
        def getresponse(self):
            return SimpleNamespace(status=200, getheader=lambda _:None, read=read)
    monkeypatch.setattr(vendor.http.client, "HTTPSConnection", FakeHTTPS)
    with pytest.raises(UsageUnavailable) as error:
        vendor.read_quota("claude",credential("claude"))
    assert read_sizes == [1024*1024+1]
    assert error.value.__context__ is None


def test_partial_google_summary_stops_on_vendor_backoff(wire):
    calls,responses = wire
    responses.extend([result({"groups":[{"displayName":"Claude and GPT models","buckets":[{"window":"weekly","remainingFraction":.1}]}]}),
                      result({},429,"510")])
    with pytest.raises(UsageUnavailable) as error:
        vendor.read_quota("agy",credential("agy"))
    assert error.value.retry_after == 510 and len(calls) == 2


def test_agy_quota_sends_antigravity_user_agent_and_falls_back_on_primary_404(wire, caplog):
    import logging
    caplog.set_level(logging.WARNING)
    calls, responses = wire
    responses.extend([
        result({"error": "not_found"}, 404),
        result({"groups": [{"displayName": "Gemini Models", "buckets": [{"window": "5h", "remainingFraction": 0.9}]}]}, 200),
    ])
    reading = vendor.read_quota("agy", credential("agy"))
    assert reading.auth_state == "ok"
    assert len(reading.windows) == 1 and reading.windows[0].percent_left == 90.0
    assert len(calls) == 2
    assert calls[0][2]["User-Agent"].startswith("antigravity/hub/")
    assert calls[1][2]["User-Agent"].startswith("antigravity/hub/")
    assert calls[1][1] == "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary"
    assert "404" in caplog.text and "test-token" not in caplog.text and "bound-project" not in caplog.text


@pytest.mark.parametrize("status", [302, 400])
def test_no_secondary_attempt_for_unlisted_status(monkeypatch, status):
    calls = []
    def fake(method, url, *args):
        calls.append(url)
        return status, None, None
    monkeypatch.setattr(vendor, "_wire", fake)
    with pytest.raises(UsageUnavailable):
        vendor.read_quota("agy", credential("agy"))
    assert len(calls) == 1


def test_each_host_visited_once_in_partial_result(monkeypatch):
    calls = []
    def fake(method, url, *args):
        calls.append(url)
        if url == vendor._AGY:
            return 404, None, None
        return 200, None, {"groups": [{"displayName": "Claude and GPT Models", "buckets": [
            {"window": "weekly", "remainingFraction": 0.5}]}]}
    monkeypatch.setattr(vendor, "_wire", fake)
    assert vendor.read_quota("agy", credential("agy")).windows
    assert len(calls) == len(set(calls))


def test_denial_does_not_bypass_host_and_retains_long_vendor_embargo_end_to_end(monkeypatch, tmp_path):
    from lens.domains.usage import credential_store as vault, monitor
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    vault.replace_oauth("agy", 1, "fake-access", "fake-refresh", 10**10, "fixture-proj")
    calls = []
    def fake(method, url, *args):
        calls.append(url)
        return 403, 1800, None
    monkeypatch.setattr(vendor, "_wire", fake)
    # 1. Single call on 403 (no fallback bypass) and retry_after=1800 preserved on QuotaReading
    reading = vendor.read_quota("agy", credential("agy"))
    assert reading.auth_state == "no_access" and reading.retry_after == 1800 and len(calls) == 1

    # 2. End-to-end monitor enforces the 1800s embargo while preserving no_access display state
    calls.clear()
    store = monitor.UsageMonitor(tmp_path / "usage" / "subscriptions.sqlite3")
    assert store.poll("agy", 1, now=10000) is True
    assert len(calls) == 1
    row = next(r for r in store.snapshot().accounts if r.provider == "agy" and r.slot == 1)
    assert row.auth_state == "no_access"
    assert row.next_check_at == 11800
    # Subsequent poll before 11800 makes zero vendor calls
    assert store.poll("agy", 1, now=11799) is False
    assert len(calls) == 1
