import { app, BrowserWindow, shell } from "electron";
import { fileURLToPath } from "node:url";
import {
  ACADEMY_ORIGIN,
  isAcademyUrl,
  navigationDecision,
} from "./navigation-policy.mjs";

let mainWindow;

function openExternal(value) {
  if (navigationDecision(value) === "external") {
    void shell.openExternal(value);
  }
}

function handleNavigation(event, value) {
  const decision = navigationDecision(value);
  if (decision === "allow") return;

  event.preventDefault();
  if (decision === "external") openExternal(value);
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    title: "The Academy",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: fileURLToPath(new URL("./preload.mjs", import.meta.url)),
    },
  });

  mainWindow.webContents.on("will-navigate", (event, value) => {
    handleNavigation(event, value);
  });
  mainWindow.webContents.on("will-redirect", (event, value) => {
    handleNavigation(event, value);
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: "deny" };
  });

  const installerSmokeOrigin = process.env.ACADEMY_INSTALLER_SMOKE_ORIGIN;
  if (installerSmokeOrigin) {
    if (!isAcademyUrl(installerSmokeOrigin, ACADEMY_ORIGIN)) {
      throw new Error(
        `Installer smoke origin must be the verified Academy origin (${ACADEMY_ORIGIN}).`,
      );
    }
    void mainWindow.loadURL(installerSmokeOrigin).catch((error) => {
      console.error("Could not load the verified Academy smoke origin.", error);
    });
  } else {
    // The installer includes the Vite output and never needs the hosted Academy
    // origin to start. This also makes the desktop build usable without a
    // network connection.
    void mainWindow.loadFile(
      fileURLToPath(new URL("../dist/public/index.html", import.meta.url)),
    );
  }
  mainWindow.on("closed", () => {
    mainWindow = undefined;
  });
}

app.whenReady().then(() => {
  createMainWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});