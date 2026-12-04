// Pilot F&B Realistic Read SLO (Tier 2):
// Peak 100 VU sustained + 250 VU spike behind cafe NAT IP fetching public catalog & CMS through Nginx.
// The cafe profile represents a shared Wi-Fi network with 50 guests opening the menu.
// Hard Gate: p95 < 200ms, zero HTTP 429, zero failed GETs.
import http from "k6/http";
import { check, sleep } from "k6";
import { Counter } from "k6/metrics";

const base = __ENV.NGINX_URL || "http://127.0.0.1:18090";
const store = __ENV.STORE_SLUG || "e2e-kasir";
const mode = __ENV.LOAD_MODE || "cafe";
const tooMany = new Counter("menu_429");
const thresholds = {
  menu_429: ["count==0"],
  http_req_failed: ["rate==0"],
  http_req_duration: ["p(95)<200"],
};

const profiles = {
  smoke: { vus: 20, duration: "20s" },
  cafe: { vus: 50, duration: "60s" },
  pilot: {
    stages: [
      { duration: "20s", target: 50 },
      { duration: "40s", target: 100 },
      { duration: "20s", target: 250 },
      { duration: "20s", target: 0 },
    ],
  },
};
if (!Object.hasOwn(profiles, mode)) throw new Error(`Unknown LOAD_MODE: ${mode}`);
export const options = { ...profiles[mode], thresholds };

export default function () {
  for (const path of ["catalog", "cms"]) {
    const res = http.get(`${base}/api/v1/public/stores/${store}/${path}`);
    tooMany.add(res.status === 429 ? 1 : 0);
    check(res, { [`${path} 200`]: (r) => r.status === 200 });
  }
  // Two initial menu reads per guest, with time to read before opening again.
  sleep(mode === "cafe" ? 6 : 2);
}
