// One small process per ACP launch. Only the host holds the other end of its IPC channel.
// The agent inherits the three ACP streams, never the control channel or the job handle.
import { spawn } from "node:child_process";
import { closeSync } from "node:fs";
import type { CommandLine } from "./command.ts";

if (process.send === undefined) throw new Error("ACP supervisor requires a parent");

const windows = process.platform === "win32";

/** Bind this supervisor before spawning anything, so even the agent's first child is covered. */
async function enterJob(): Promise<() => void> {
  const { load } = await import("koffi");
  const kernel = load("kernel32.dll");
  const create = kernel.func("void * __stdcall CreateJobObjectW(void *, void *)");
  const set = kernel.func("int __stdcall SetInformationJobObject(void *, int, void *, uint32_t)");
  const assign = kernel.func("int __stdcall AssignProcessToJobObject(void *, void *)");
  const self = kernel.func("void * __stdcall GetCurrentProcess()");
  const get = kernel.func("void * __stdcall GetStdHandle(int)");
  const close = kernel.func("int __stdcall CloseHandle(void *)");
  const job = create(null, null);
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION. BasicLimitInformation.LimitFlags follows
  // two LARGE_INTEGERs. All other limits are zero. The only handle dies with this process.
  const limits = Buffer.alloc(process.arch === "ia32" ? 112 : 144);
  limits.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  if (!job || !set(job, 9, limits, limits.length) || !assign(job, self())) {
    throw new Error("Could not isolate the agent process tree");
  }
  // Drop our copies after inheritance. An extra writer would hide the agent's stdout EOF.
  return () => {
    for (const fd of [-10, -11, -12]) close(get(fd));
  };
}

function stopGroup(): never {
  // A Windows process exit closes the anonymous job. On POSIX only ever signal the
  // private group we lead, never a pid read from disk or supplied by another process.
  if (!windows) process.kill(-process.pid, "SIGKILL");
  process.exit(1);
}

process.once("disconnect", stopGroup);
// SIGTERM is delivered to the whole group. Wait for the agent during its grace period.
if (!windows) process.on("SIGTERM", () => {});

// The host acknowledges by closing the control channel. Do not race a final IPC write
// against process exit: a write callback does not mean the parent read the result.
function report(
  result: { spawnError: string } | { code: number | null; signal: NodeJS.Signals | null },
): void {
  if (!process.connected) stopGroup();
  const deadline = setTimeout(stopGroup, 1000);
  process.send?.(result, (error) => {
    if (error) {
      clearTimeout(deadline);
      stopGroup();
    }
  });
}

process.once("message", async (line: CommandLine) => {
  try {
    const release = windows
      ? await enterJob()
      : () => {
          for (const fd of [0, 1, 2]) closeSync(fd);
        };
    if (!process.connected) stopGroup();
    const child = spawn(line.command, line.args, {
      env: line.env,
      stdio: "inherit",
      windowsHide: true,
      ...(line.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    child.once("error", (error: NodeJS.ErrnoException) =>
      report({ spawnError: error.code ?? "spawn" }),
    );
    child.once("spawn", release);
    child.once("exit", (code, signal) => {
      if (windows) process.exit(code ?? 1);
      report({ code, signal });
    });
  } catch {
    report({ spawnError: "process isolation or launch failed" });
  }
});
