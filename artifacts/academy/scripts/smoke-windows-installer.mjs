import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ACADEMY_ORIGIN } from "../desktop/navigation-policy.mjs";

const academyDirectory = path.resolve(import.meta.dirname, "..");
const installerDirectory = path.join(academyDirectory, "dist", "desktop");
const commandTimeout = 120_000;
const startupTimeout = 45_000;
const shutdownTimeout = 20_000;

function fail(stage, message) {
  throw new Error(`${stage}_FAILURE: ${message}`);
}

function run(command, args, { timeout = commandTimeout } = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout,
    windowsHide: true,
  });
  if (result.error) {
    return {
      ok: false,
      status: result.status,
      output: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error.message}`,
    };
  }
  return {
    ok: result.status === 0,
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
  };
}

async function findInstaller() {
  let files;
  try {
    files = await fs.promises.readdir(installerDirectory);
  } catch (error) {
    fail(
      "INSTALLER",
      `could not read the generated installer directory: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
  const candidates = files
    .filter((name) => /^The-Academy-Setup-.*\.exe$/i.test(name))
    .map((name) => path.join(installerDirectory, name));
  if (candidates.length !== 1) {
    fail(
      "INSTALLER",
      `expected one generated NSIS installer in ${installerDirectory}, found ${candidates.length}.`,
    );
  }
  return candidates[0];
}

async function probeProductionOrigin() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(ACADEMY_ORIGIN, {
      redirect: "follow",
      signal: controller.signal,
    });
    const finalOrigin = new URL(response.url).origin;
    return {
      reachable: response.ok && finalOrigin === new URL(ACADEMY_ORIGIN).origin,
      detail:
        finalOrigin === new URL(ACADEMY_ORIGIN).origin
          ? `HTTP ${response.status} ${response.statusText}`.trim()
          : `redirected to ${finalOrigin}`,
    };
  } catch (error) {
    return {
      reachable: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function getAvailablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not reserve a local debugging port.");
  }
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return address.port;
}

async function readPageTarget(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(2_000),
  });
  if (!response.ok) {
    throw new Error(`DevTools returned HTTP ${response.status}.`);
  }
  const targets = await response.json();
  return targets.find((target) => target.type === "page") ?? null;
}

async function waitForPage(child, port, expectedOrigin) {
  const deadline = Date.now() + startupTimeout;
  let lastError = "no Chromium page target is available";
  while (Date.now() < deadline) {
    if (child.pid === undefined) {
      fail(
        "LAUNCH",
        "Windows could not start the installed Academy executable.",
      );
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      fail(
        "LAUNCH",
        `The installed application exited before opening its window (code ${child.exitCode}, signal ${child.signalCode}).`,
      );
    }
    try {
      const target = await readPageTarget(port);
      if (target) {
        const parsedUrl = new URL(target.url);
        const expected = expectedOrigin ? new URL(expectedOrigin) : undefined;
        const correctOrigin = expected
          ? parsedUrl.origin === expected.origin
          : parsedUrl.protocol === "file:" &&
            /\/index\.html$/i.test(parsedUrl.pathname);
        const academyTitle = /the academy/i.test(target.title ?? "");
        if (correctOrigin && academyTitle) return target;
        lastError = `page opened at ${target.url} with title "${target.title ?? ""}"`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await delay(250);
  }
  fail(
    "LAUNCH",
    `timed out waiting for the packaged Academy page: ${lastError}`,
  );
}

function closeMainWindow(pid) {
  const powershell = [
    "$p = Get-Process -Id " + pid + " -ErrorAction SilentlyContinue;",
    "if (-not $p) { exit 0 };",
    "if (-not $p.CloseMainWindow()) { exit 3 };",
    "if (-not $p.WaitForExit(15000)) { exit 4 };",
    "exit 0",
  ].join(" ");
  return run(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", powershell],
    { timeout: shutdownTimeout },
  );
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timeout);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

function forceStopTree(pid) {
  return run("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
    timeout: 15_000,
  });
}

async function main() {
  if (process.platform !== "win32") {
    fail("INSTALLER", "this smoke test must run on a Windows runner.");
  }

  const installerPath = await findInstaller();
  const tempRoot = await fs.promises.mkdtemp(
    path.join(
      process.env.RUNNER_TEMP ?? os.tmpdir(),
      "academy-installer-smoke-",
    ),
  );
  const installDirectory = path.join(tempRoot, "installed");
  let appProcess;
  let smokePassed = false;
  let cleanupError;

  try {
    const origin = await probeProductionOrigin();
    if (origin.reachable) {
      console.log(
        `NETWORK_CHECK: ${ACADEMY_ORIGIN} reachable (${origin.detail}).`,
      );
    } else {
      console.warn(
        `NETWORK_UNAVAILABLE: ${ACADEMY_ORIGIN} (${origin.detail}); the installer will be checked using its bundled offline page.`,
      );
    }

    const install = run(installerPath, ["/S", `/D=${installDirectory}`]);
    if (!install.ok) {
      fail(
        "INSTALLER",
        `silent NSIS install exited with ${install.status ?? "an error"}${install.output ? `: ${install.output}` : ""}.`,
      );
    }

    const executablePath = path.join(installDirectory, "The Academy.exe");
    if (!(await fs.promises.stat(executablePath).catch(() => null))?.isFile()) {
      fail(
        "INSTALLER",
        `the silent install completed but did not create ${executablePath}.`,
      );
    }

    const debugPort = await getAvailablePort();
    appProcess = spawn(
      executablePath,
      [
        `--remote-debugging-address=127.0.0.1`,
        `--remote-debugging-port=${debugPort}`,
        "--remote-allow-origins=*",
      ],
      {
        env: {
          ...process.env,
          ACADEMY_INSTALLER_SMOKE_ORIGIN: origin.reachable
            ? ACADEMY_ORIGIN
            : "",
        },
        stdio: "ignore",
        windowsHide: false,
      },
    );
    appProcess.once("error", (error) => {
      console.error(`LAUNCH_FAILURE: ${error.message}`);
    });

    const target = await waitForPage(
      appProcess,
      debugPort,
      origin.reachable ? ACADEMY_ORIGIN : "",
    );
    console.log(
      `LAUNCH_CHECK: The Academy opened at ${target.url} (title: ${target.title}).`,
    );

    const close = closeMainWindow(appProcess.pid);
    if (!close.ok || !(await waitForExit(appProcess, shutdownTimeout))) {
      fail(
        "LAUNCH",
        `The Academy window did not close cleanly${close.output ? `: ${close.output}` : ""}.`,
      );
    }
    console.log("SHUTDOWN_CHECK: The Academy closed cleanly.");
    smokePassed = true;
  } finally {
    if (appProcess?.pid && appProcess.exitCode === null) {
      forceStopTree(appProcess.pid);
      await waitForExit(appProcess, shutdownTimeout);
    }

    const uninstallerPath = path.join(installDirectory, "unins000.exe");
    if (fs.existsSync(uninstallerPath)) {
      const uninstall = run(uninstallerPath, ["/S"]);
      if (!uninstall.ok) {
        cleanupError = `silent uninstall exited with ${uninstall.status ?? "an error"}.`;
      }
    }
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  }

  if (cleanupError) fail("CLEANUP", cleanupError);
  if (!smokePassed)
    fail("LAUNCH", "the installer smoke test did not complete.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
