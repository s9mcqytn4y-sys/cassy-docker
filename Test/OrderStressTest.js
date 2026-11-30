// Pilot F&B Realistic Write/Checkout Stress SLO (Tier 2):
// 1. Peak 100 VU + 250 VU spike on server quote endpoint (p95 < 500ms, failed < 0.5%).
// 2. Idempotency storm: 20 concurrent identical Idempotency-Key submits must never trigger 5xx.
import http from "k6/http";
import { check, sleep } from "k6";
import { Counter } from "k6/metrics";

const base = __ENV.API_URL || "http://127.0.0.1:18090";
const store = __ENV.STORE_SLUG || "e2e-kasir";
const productId = __ENV.PRODUCT_ID || "00000000-0000-0000-0000-000000000001";
const variantId = __ENV.VARIANT_ID || "00000000-0000-0000-0000-000000000002";
const serverErrors = new Counter("order_5xx");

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
  },
  thresholds: {
    order_5xx: ["count==0"],
    "http_req_duration{scenario:quote_stress}": ["p(95)<500"],
    "http_req_failed{scenario:quote_stress}": ["rate<0.005"],
  },
};

export function quoteFlow() {
  const payload = JSON.stringify({
    order_type: "dine_in",
    items: [{ product_id: productId, variant_id: variantId, quantity: 1 }],
  });
  const res = http.post(`${base}/api/v1/public/stores/${store}/orders/quote`, payload, {
    headers: { "Content-Type": "application/json" },
  });
  if (res.status >= 500) serverErrors.add(1);
  check(res, { "quote non-5xx": (r) => r.status < 500 });
  sleep(1);
}

export function idempotencyStorm() {
  const payload = JSON.stringify({
    idempotency_key: "k6-idempotency-storm-fixed-key",
    order_type: "dine_in",
    items: [{ product_id: productId, variant_id: variantId, quantity: 1 }],
  });
  const res = http.post(`${base}/api/v1/public/guest/orders`, payload, {
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Protection": "1",
    },
  });
  if (res.status >= 500) serverErrors.add(1);
  check(res, { "idempotency storm no 5xx": (r) => r.status < 500 });
}
