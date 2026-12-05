"use strict";
/**
 * Teleflow desktop app (Electron main process).
 *
 * Starts the internal Teleflow server (dist/server.js) on localhost,
 * then shows the GUI (served by that server) in a window. No terminal
 * and no separate server to run: double-click the app and it just
 * works. The first run shows the login wizard (api_id/api_hash from
 * my.telegram.org); the session and credentials live in the OS
 * app-data folder (app.getPath("userData")).
 *
 * The server code is required lazily (inside startServer) so the
 * TELEFLOW_DATA_DIR / TG_OUT_DIR env vars below are already set when
 * config.ts is first imported.
 */

const path = require("path");
const http = require("http");
const { app, BrowserWindow, dialog } = require("electron");

app.setName("Teleflow");

// Point the server's local state (session, api.json, history, settings)
// at the OS app-data folder, and default downloads at the OS Downloads
// folder. Must be set before the server code is required, because
// config.ts reads these env vars at import time.
process.env.TELEFLOW_DATA_DIR =
  process.env.TELEFLOW_DATA_DIR || app.getPath("userData");
process.env.TG_OUT_DIR =
  process.env.TG_OUT_DIR || app.getPath("downloads");

const DEFAULT_PORT = 8787;

let mainWindow = null;
let server = null; // TeleflowServer
let serverPort = DEFAULT_PORT;
let isQuitting = false;

function serverUrl() {
  return `http://127.0.0.1:${serverPort}/`;
}

/** Poll GET / until the server answers 200 (or time out). */
function waitForServer(port, timeoutMs = 10000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const probe = () => {
      const req = http.get(
        { host: "127.0.0.1", port, path: "/", timeout: 2000 },
        (res) => {
          res.resume();
          if (res.statusCode === 200) return resolve();
          retry();
        },
      );
      req.on("timeout", () => {
        req.destroy();
        retry();
      });
      req.on("error", retry);
      function retry() {
        if (Date.now() - started > timeoutMs) {
          return reject(
            new Error("Timed out waiting for the Teleflow server."),
          );
        }
        setTimeout(probe, 250);
      }
    };
    probe();
  });
}

async function startServer() {
  // Require here, not at the top, so the env vars above are set first.
  const { startOnFreePort } = require(path.join(
    __dirname,
    "..",
    "dist",
    "server.js",
  ));
  const started = await startOnFreePort(DEFAULT_PORT);
  server = started.server;
  serverPort = started.port;
  await waitForServer(serverPort);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: "Teleflow",
    show: false,
    backgroundColor: "#ffffff",
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });
  mainWindow.loadURL(serverUrl());
  mainWindow.once("ready-to-show", () => {
    if (mainWindow) mainWindow.show();
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

async function stopServer() {
  if (server) {
    try {
      await server.close();
    } catch {
      // Already stopped; fine.
    }
    server = null;
  }
}

app.whenReady().then(async () => {
  try {
    await startServer();
  } catch (err) {
    dialog.showErrorBox(
      "Teleflow could not start",
      `The internal server failed to start:\n${(err && err.message) || err}`,
    );
    app.quit();
    return;
  }
  createWindow();
});

app.on("window-all-closed", () => {
  // On macOS the app stays in the dock until Cmd+Q; everywhere else,
  // quitting when the window closes is the expected behaviour.
  if (process.platform !== "darwin") {
    void (async () => {
      await stopServer();
      app.quit();
    })();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on("before-quit", async (event) => {
  // Stop the internal server (disconnects Telegram cleanly) before
  // quitting. The flag lets the second app.quit() through.
  if (server && !isQuitting) {
    event.preventDefault();
    isQuitting = true;
    await stopServer();
    app.quit();
  }
});
