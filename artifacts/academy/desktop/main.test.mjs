import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktopDirectory = path.dirname(fileURLToPath(import.meta.url));

describe("Academy desktop packaging", () => {
  it("ships a preload bridge without exposing Node integration", () => {
    const main = fs.readFileSync(
      path.join(desktopDirectory, "main.mjs"),
      "utf8",
    );
    const preload = fs.readFileSync(
      path.join(desktopDirectory, "preload.mjs"),
      "utf8",
    );

    expect(main).toContain("nodeIntegration: false");
    expect(main).toContain("contextIsolation: true");
    expect(main).toContain(
      'fileURLToPath(new URL("./preload.mjs", import.meta.url))',
    );
    expect(main).toContain("loadFile");
    expect(main).not.toContain("loadURL(ACADEMY_URL)");
    expect(main).toContain("ACADEMY_INSTALLER_SMOKE_ORIGIN");
    expect(main).toContain(
      "isAcademyUrl(installerSmokeOrigin, ACADEMY_ORIGIN)",
    );
    expect(preload).toContain("contextBridge.exposeInMainWorld");
    expect(preload).toContain("isOfflineInstall: true");
    expect(preload).not.toContain("ipcRenderer");
  });

  it("uses the hosted origin only when the installer smoke flag is set", () => {
    const main = fs.readFileSync(
      path.join(desktopDirectory, "main.mjs"),
      "utf8",
    );

    expect(main.indexOf("if (installerSmokeOrigin)")).toBeLessThan(
      main.indexOf("loadURL(installerSmokeOrigin)"),
    );
    expect(main).toContain("loadFile");
  });
});