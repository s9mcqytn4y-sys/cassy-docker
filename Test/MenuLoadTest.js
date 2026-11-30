// Pilot F&B Realistic Read SLO (Tier 2):
// Peak 100 VU sustained + 250 VU spike behind cafe NAT IP fetching public catalog & CMS through Nginx.
// Hard Gate: p95 < 200ms, zero HTTP 429, zero failed GETs.
import http from "k6/http";
import { check, sleep } from "k6";
import { Counter } from "k6/metrics";

const base = __ENV.NGINX_URL || "http://127.0.0.1:18090";
const store = __ENV.STORE_SLUG || "e2e-kasir";
const mode = __ENV.LOAD_MODE || "pilot";
const tooMany = new Counter("menu_429");

export const options =
  mode === "smoke"
    ? {
        vus: 20,
        duration: "20s",
        thresholds: {
          menu_429: ["count==0"],
          http_req_failed: ["rate==0"],
          http_req_duration: ["p(95)<200"],
        },
      }
    : {
        stages: [
          { duration: "20s", target: 50 },
          { duration: "40s", target: 100 },
          { duration: "20s", target: 250 },
          { duration: "20s", target: 0 },
        ],
        thresholds: {
          menu_429: ["count==0"],
          http_req_failed: ["rate==0"],
          http_req_duration: ["p(95)<200"],
        },
      };

export default function () {
  for (const path of ["catalog", "cms"]) {
    const res = http.get(`${base}/api/v1/public/stores/${store}/${path}`);
    if (res.status === 429) tooMany.add(1);
    check(res, { [`${path} 200`]: (r) => r.status === 200 });
  }
  sleep(2);
}
