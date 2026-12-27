"""Per-experiment resource limits on the training Mac."""
from pathlib import Path
import json, re, shutil, subprocess, time, sys


def sample():
    def output(*cmd):
        return subprocess.check_output(cmd, text=True)

    return dict(
        time=time.time(),
        disk=round(shutil.disk_usage(".").free / 2**30, 2),
        pressure=int(output("sysctl", "-n", "kern.memorystatus_vm_pressure_level")),
        swap=float(re.search(r"used = ([\d.]+)M", output("sysctl", "vm.swapusage"))[1]),
        mib=round(int(output("du", "-sk", ".").split()[0]) / 1024, 2),
    )


def check(peak=0):
    d = sample()
    with open("resource.jsonl", "a") as f:
        f.write(json.dumps(dict(d, mlx=round(peak, 3))) + "\n")
    if (
        Path("STOP").exists()
        or d["disk"] < 45
        or d["swap"] > 10240
        or d["pressure"] != 1
        or d["mib"] >= 400
        or peak > 12
    ):
        raise RuntimeError("Resource stop " + str(d))


if __name__ == "__main__":
    check()
    child = subprocess.Popen([sys.executable, "-u", *sys.argv[1:]])
    try:
        while child.poll() is None:
            check()
            time.sleep(2)
    finally:
        if child.poll() is None:
            child.terminate()
            child.wait()
    raise SystemExit(child.returncode)
