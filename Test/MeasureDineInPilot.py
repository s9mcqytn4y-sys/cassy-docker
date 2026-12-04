"""Measure one fixture shift against DockerComposeTest on loopback."""

import http.client
import json
import time
import uuid


API_PORT = 18080
STUB_PORT = 9200
STORE = "e2e-kasir"
DRAWER = "e2e00030-0000-4000-8000-000000000001"
PRODUCT = "e2e00020-0000-4000-8000-000000000002"
TABLE_QR = "e2e-kasir-meja-u1-qrcode"
NOTIFICATION_URL = "http://api:8080/api/v1/payments/midtrans/webhook/" + STORE
OPENING_FLOAT = 100000


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def request(method, path, *, port=API_PORT, token=None, cookie=None, body=None, expected=(200,)):
    headers = {"Content-Type": "application/json", "X-CSRF-Protection": "1"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if cookie:
        headers["Cookie"] = cookie
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=12)
    try:
        conn.request(method, path, None if body is None else json.dumps(body), headers)
        response = conn.getresponse()
        data = json.loads(response.read() or b"{}")
        if response.status not in expected:
            code = data.get("code", "") if isinstance(data, dict) else ""
            raise RuntimeError(f"{method} {path} returned HTTP {response.status} {code}")
        return data, response.getheaders()
    finally:
        conn.close()


def login(account, pin):
    data, _ = request("POST", "/api/v1/auth/staff/login",
                      body={"store_slug": STORE, "email": account, "pin": pin})
    return data["access_token"]


def elapsed_ms(start):
    return round((time.monotonic() - start) * 1000)


def run_shift():
    request("GET", "/_stub/health", port=STUB_PORT)
    started = time.monotonic()
    owner = login("owner.e2e@cassy.local", "482913")
    cashier = login("cashier.e2e@cassy.local", "528307")
    credentials = {"environment": "sandbox", "merchant_id": "G000000000", "is_enabled": True,
                   "client_key": "SB-Mid-client-pilot-fixture", "server_key": "SB-Mid-server-pilot-fixture"}
    credential_path = "/api/v1/store/payment-credentials"
    saved, _ = request("PUT", credential_path, token=owner, body=credentials)
    require(not saved.get("connection_verified_at") and not saved.get("webhook_verified_at"), "fixture must start without BYOK evidence")
    probe, _ = request("PUT", credential_path, token=owner,
                       body={**credentials, "server_key": "", "verify_live": True})
    require(probe.get("connection_verified_at") and not probe.get("webhook_verified_at"), "API probe must prove only the connection")

    shift, _ = request("POST", "/api/v1/pos/shifts", token=cashier,
                       body={"drawer_id": DRAWER, "opening_float": OPENING_FLOAT}, expected=(201,))
    shift_id = shift["shift"]["id"]
    _, session_headers = request("POST", f"/api/v1/public/qr/{TABLE_QR}/session", body={}, expected=(200, 201))
    guest_cookie = next(value.split(";", 1)[0] for name, value in session_headers if name.lower() == "set-cookie")

    cash_received = 0
    order_to_kitchen_ms = []
    first_order_ms = None
    payments_confirmed = 0
    manual_status_checks = 0
    for method in ("cash", "qris", "cash"):
        order_start = time.monotonic()
        payload = {"idempotency_key": str(uuid.uuid4()), "customer_name": "Tamu Uji",
                   "items": [{"product_id": PRODUCT, "quantity": 1}]}
        created, _ = request("POST", "/api/v1/public/guest/orders", body=payload,
                             cookie=guest_cookie, expected=(201,))
        if first_order_ms is None:
            first_order_ms = elapsed_ms(started)
        order = created["order"]
        order_id = order["id"]
        payment_body = {"idempotency_key": str(uuid.uuid4()), "method": method}
        if method == "cash":
            payment_body["cash_tendered_amount"] = order["total_amount"] + 1000
        payment_result, _ = request("POST", f"/api/v1/pos/orders/{order_id}/payments",
                                    token=cashier, body=payment_body, expected=(200, 201))
        attempt = payment_result["payment"]
        if method == "cash":
            cash_received += attempt["amount"] + attempt.get("rounding_amount", 0)
        else:
            require(attempt["status"] == "pending", "QRIS should wait before settlement")
            evidence, _ = request("GET", credential_path, token=owner)
            require(not evidence.get("webhook_verified_at"), "pending QR alone must not verify the callback")
            confirmation, _ = request("POST", f"/_stub/charges/{attempt['provider_order_id']}/settle", port=STUB_PORT,
                                      body={"webhook_url": NOTIFICATION_URL})
            require(confirmation.get("webhook_status") == 200, "stub callback was not accepted")
            evidence, _ = request("GET", credential_path, token=owner)
            require(evidence.get("webhook_verified_at"), "settlement should verify the callback")
            manual_status_checks += 1

        detail, _ = request("GET", f"/api/v1/pos/orders/{order_id}", token=cashier)
        require(detail["order"]["payment_status"] == "paid", f"{method} did not settle")
        payments_confirmed += 1
        deadline = time.monotonic() + 5
        while True:
            queue, _ = request("GET", "/api/v1/kds/tickets?station=kitchen", token=owner)
            tickets = [ticket for ticket in queue["tickets"] if ticket["order_id"] == order_id]
            if tickets or time.monotonic() >= deadline:
                break
            time.sleep(0.1)
        require(len(tickets) == 1, f"{method} expected one kitchen ticket, got {len(tickets)}")
        order_to_kitchen_ms.append(elapsed_ms(order_start))

    counted_cash = OPENING_FLOAT + cash_received
    closed, _ = request("POST", f"/api/v1/pos/shifts/{shift_id}/close", token=cashier,
                        body={"counted_cash": counted_cash})
    report = closed["report"]
    require(report["expected_cash"] == counted_cash and report["variance"] == 0,
            "cash report must match opening float plus actual cash payments")
    return {"environment": "fixture", "order_count": 3, "setup_to_first_order_ms": first_order_ms,
            "order_to_kitchen_ms": order_to_kitchen_ms, "payments_confirmed": payments_confirmed,
            "scripted_status_interventions": manual_status_checks, "opening_float_idr": OPENING_FLOAT,
            "cash_sales_idr": cash_received, "counted_cash_idr": counted_cash,
            "expected_cash_idr": report["expected_cash"], "variance_idr": report["variance"]}


if __name__ == "__main__":
    print(json.dumps(run_shift(), indent=2))
