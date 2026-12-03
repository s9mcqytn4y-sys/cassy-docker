// Pilot F&B Realistic Write/Checkout Stress SLO (Tier 2):
// 1. Peak 100 VU + 250 VU spike on server quote endpoint (p95 < 500ms, failed < 0.5%).
// 2. Idempotency storm: 20 authenticated guest submissions produce one order.
// Open a shift for the fixture store before running this test.
import http from "k6/http";
import { check, sleep } from "k6";
import { Counter } from "k6/metrics";

const base = __ENV.API_URL || "http://127.0.0.1:18080";
const store = __ENV.STORE_SLUG || "e2e-kasir";
const productId = __ENV.PRODUCT_ID || "e2e00020-0000-4000-8000-000000000002";
const tableQr = __ENV.TABLE_QR || "e2e-kasir-meja-u1-qrcode";
const serverErrors = new Counter("order_5xx");
const ordersCreated = new Counter("orders_created");
const orderReplays = new Counter("order_replays");
const throttledOrders = new Counter("throttled_orders");
const recoveredOrders = new Counter("recovered_orders");
const expectedOrderStatus = http.expectedStatuses(200, 201, 429);
const headers = { "Content-Type": "application/json", "X-CSRF-Protection": "1" };
const items = [{ product_id: productId, quantity: 1 }];

export const options = {
  scenarios: {
    quote_stress: {
      executor: "ramping-vus",
      exec: "quoteFlow",
      startVUs: 10,
      stages: [
        { duration: "20s", target: 100 },
        { duration: "20s", target: 250 },
        { duration: "15s", target: 0 },
      ],
    },
    idempotency_storm: {
      executor: "shared-iterations",
      exec: "idempotencyStorm",
      vus: 20,
      iterations: 20,
      startTime: "10s",
    },
    throttle_recovery: {
      executor: "shared-iterations",
      exec: "throttleRecovery",
      vus: 1,
      iterations: 1,
      startTime: "75s",
    },
  },
  thresholds: {
    order_5xx: ["count==0"],
    orders_created: ["count==1"],
    order_replays: ["count>0"],
    throttled_orders: ["count>0"],
    recovered_orders: ["count==1"],
    "checks{scenario:idempotency_storm}": ["rate==1"],
    "checks{scenario:quote_stress}": ["rate==1"],
    "checks{scenario:throttle_recovery}": ["rate==1"],
    "http_req_duration{scenario:quote_stress}": ["p(95)<500"],
    "http_req_failed{scenario:quote_stress}": ["rate<0.005"],
  },
};

export function setup() {
  const session = http.post(`${base}/api/v1/public/qr/${tableQr}/session`, "{}", { headers });
  const cookie = session.cookies["__Secure-mc_guest"]?.[0]?.value;
  if (!cookie) throw new Error(`Fixture session unavailable (HTTP ${session.status}); confirm the store shift is open`);
  return { cookie, key: `k6-order-${Date.now()}` };
}

export function quoteFlow() {
  const payload = JSON.stringify({
    order_type: "dine_in",
    items,
  });
  const res = http.post(`${base}/api/v1/public/stores/${store}/orders/quote`, payload, {
    headers: { "Content-Type": "application/json" },
  });
  serverErrors.add(res.status >= 500 ? 1 : 0);
  check(res, { "quote accepted": (r) => r.status === 200 });
  sleep(1);
}

export function idempotencyStorm({ cookie, key }) {
  const payload = JSON.stringify({
    idempotency_key: key,
    items,
  });
  const res = http.post(`${base}/api/v1/public/guest/orders`, payload, {
    headers: { ...headers, Cookie: `__Secure-mc_guest=${cookie}` },
    responseCallback: expectedOrderStatus,
  });
  serverErrors.add(res.status >= 500 ? 1 : 0);
  ordersCreated.add(res.status === 201 ? 1 : 0);
  orderReplays.add(res.status === 200 ? 1 : 0);
  throttledOrders.add(res.status === 429 ? 1 : 0);
  check(res, { "order created, replayed or rate-limited": (r) => [200, 201, 429].includes(r.status) });
}

export function teardown({ cookie }) {
  const response = http.get(`${base}/api/v1/public/guest/orders`, {
    headers: { Cookie: `__Secure-mc_guest=${cookie}` },
  });
  if (response.status !== 200 || response.json("orders").length !== 1) {
    throw new Error("Idempotency storm must persist exactly one order for its guest session");
  }
}

export function throttleRecovery({ cookie, key }) {
  // The storm starts at 10s; the 60s session window has elapsed by this checkpoint.
  const res = http.post(`${base}/api/v1/public/guest/orders`, JSON.stringify({ idempotency_key: key, items }), {
    headers: { ...headers, Cookie: `__Secure-mc_guest=${cookie}` },
  });
  recoveredOrders.add(res.status === 200 ? 1 : 0);
  check(res, { "session recovers with the existing order after throttle window": (r) => r.status === 200 });
}
