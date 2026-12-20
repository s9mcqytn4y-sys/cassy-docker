"""Run the disposable fixture lifecycle, NAT, idempotency and chaos gates."""

import argparse
import json
import os
from pathlib import Path
import subprocess

from MeasureDineInPilot import DRAWER, OPENING_FLOAT, login, request, require, run_shift


def run_k6(script, output, mode=None):
    summary = output / f"{Path(script).stem}{mode or ''}.json"
    summary.unlink(missing_ok=True)
    host = "host.containers.internal" if os.name == "nt" else "127.0.0.1"
    command = ["podman", "run", "--rm"]
    if os.name != "nt":
        command += ["--network", "host", "--userns=keep-id", "--user", f"{os.getuid()}:{os.getgid()}"]
    command += ["-e", f"API_URL=http://{host}:18080", "-e", f"NGINX_URL=http://{host}:18090"]
    if mode:
        command += ["-e", f"LOAD_MODE={mode}"]
    command += ["-v", f"{Path(__file__).parent.resolve()}:/scripts:ro",
                "-v", f"{output.resolve()}:/evidence", "docker.io/grafana/k6:1.3.0", "run",
                f"--summary-export=/evidence/{Path(script).stem}{mode or ''}.json", f"/scripts/{script}"]
    subprocess.run(command, check=True)
    require(summary.is_file() and bool(json.loads(summary.read_text(encoding="utf-8")).get("metrics")),
            "k6 must write its metrics artifact successfully")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capacity", action="store_true", help="Also enforce the 100/250 VU menu gate")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    lifecycle = run_shift()
    (args.output / "Lifecycle.json").write_text(json.dumps(lifecycle, indent=2), encoding="utf-8")
    print(json.dumps(lifecycle))
    cashier = login("cashier.e2e@cassy.local", "528307")
    shift, _ = request("POST", "/api/v1/pos/shifts", token=cashier,
                       body={"drawer_id": DRAWER, "opening_float": OPENING_FLOAT}, expected=(201,))
    shift_id = shift["shift"]["id"]
    try:
        run_k6("MenuLoadTest.js", args.output, "cafe")
        run_k6("OrderStressTest.js", args.output)
        before, _ = request("GET", f"/api/v1/pos/shifts/{shift_id}/x-report", token=cashier)
        subprocess.run(["pwsh", "-NoProfile", "-File", str(Path(__file__).parent.parent /
                        "Scripts" / "Invoke-ChaosBenchmark.ps1")], check=True)
        after, _ = request("GET", f"/api/v1/pos/shifts/{shift_id}/x-report", token=cashier)
        stable_before = {key: value for key, value in before.items() if key != "generated_at"}
        stable_after = {key: value for key, value in after.items() if key != "generated_at"}
        require(stable_before == stable_after, "chaos changed the fixture shift ledger")
        (args.output / "ChaosLedger.json").write_text(json.dumps({"before": before, "after": after}, indent=2), encoding="utf-8")
        if args.capacity:
            run_k6("MenuLoadTest.js", args.output, "pilot")
    finally:
        closed, _ = request("POST", f"/api/v1/pos/shifts/{shift_id}/close", token=cashier,
                            body={"counted_cash": OPENING_FLOAT})
        require(closed["report"]["variance"] == 0, "load-test shift does not reconcile")
    print("RESULT PASS: fixture lifecycle, cafe NAT, quote, idempotency, throttle, chaos and shift ledger")


if __name__ == "__main__":
    main()
