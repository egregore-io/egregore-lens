"use strict";
const { spawn } = require("node:child_process");

// The accepted socket itself crosses the process boundary. Never look up the
// peer by a path, a discovery record, or a PID supplied by the client.
const monitor = String.raw`
import os, select, socket, struct, subprocess, sys
sock = socket.socket(fileno=3)
def credentials():
    return struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
peer = credentials()
pid, uid, _ = peer
if pid <= 0 or uid != os.getuid():
    sys.exit(1)
try:
    pin = sock.getsockopt(socket.SOL_SOCKET, getattr(socket, "SO_PEERPIDFD", 77))
except OSError as e:
    import errno
    if e.errno != errno.ENOPROTOOPT:
        raise
    if hasattr(os, "pidfd_open"):
        pin = os.pidfd_open(pid)
    elif os.uname().machine == "x86_64":
        # Standalone Python and older glibc may both lack the wrapper.
        import ctypes
        pin = ctypes.CDLL(None, use_errno=True).syscall(434, pid, 0)
        if pin < 0:
            sys.exit(1)
    else:
        sys.exit(1)
poll = select.poll()
poll.register(pin, select.POLLIN)
def check():
    # Linux resolves SO_PEERCRED from the socket's original struct pid.
    if credentials() != peer or poll.poll(0):
        sys.exit(1)
check()
service = False
with open(f"/proc/{pid}/cgroup") as groups:
    if any(line.strip().split(":", 2)[-1].endswith("/nexus-gateway.service") for line in groups):
        main = subprocess.check_output(["/usr/bin/systemctl", "--user", "show",
            "--property=MainPID", "--value", "nexus-gateway.service"], timeout=1)
        service = int(main) == pid
check()
print(pid, int(service), flush=True)
if sys.stdin.readline() != "verify\n":
    sys.exit(1)
check()
sock.close()
print("ready", flush=True)
poll.register(0, select.POLLIN)
poll.poll()
`;

function verifyGatewayPeer(socket, python, identify) {
  return new Promise((resolve, reject) => {
    const fd = socket._handle?.fd;
    if (process.platform !== "linux" || !python || !Number.isInteger(fd) || fd < 0) {
      return reject(new Error("Gateway peer unavailable"));
    }
    const child = spawn(python, ["-I", "-S", "-c", monitor], {
      stdio: ["pipe", "pipe", "ignore", fd],
    });
    const timer = setTimeout(fail, 4000);
    function fail() {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error("Unverified Gateway peer"));
    }
    socket.once("close", () => {
      clearTimeout(timer);
      child.kill();
    });
    child.once("error", fail);
    child.once("exit", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    const lines = require("node:readline").createInterface({ input: child.stdout });
    let current;
    lines.on("line", async line => {
      try {
        if (line === "ready" && current?.() && !socket.destroyed) {
          clearTimeout(timer);
          resolve(current);
          return;
        }
        const match = /^(\d+) ([01])$/.exec(line);
        if (!match || current) return fail();
        current = await identify(Number(match[1]), match[2] === "1");
        if (!current?.() || socket.destroyed) return fail();
        child.stdin.write("verify\n");
      } catch { fail(); }
    });
  });
}
module.exports = { verifyGatewayPeer };
