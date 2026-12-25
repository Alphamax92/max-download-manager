import electron from 'electron';
const { app, BrowserWindow, Tray, Menu, shell, dialog } = electron;
import electronUpdaterPkg from 'electron-updater';
const { autoUpdater } = electronUpdaterPkg;
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { DownloadLedger } from './packages/core/src/ledger/database.js';
import { PreflightInspector } from './packages/core/src/ledger/preflight.js';
import { RpcServer } from './packages/core/src/server/rpc-server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getAssetPath(filename) {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'app.asar.unpacked', 'assets', filename) : '',
    process.resourcesPath ? path.join(process.resourcesPath, 'assets', filename) : '',
    path.join(__dirname, 'assets', filename)
  ].filter(Boolean);
  return candidates.find(p => fs.existsSync(p)) || path.join(__dirname, 'assets', filename);
}

const debugLogPath = path.join(os.homedir(), 'mdm-debug.log');
function debugLog(...args) {
  try {
    fs.appendFileSync(debugLogPath, `[${new Date().toISOString()}] ${args.join(' ')}\n`);
  } catch {}
}

debugLog('MDM process starting, PID:', process.pid);

dialog.showErrorBox = (title, content) => {
  debugLog('Error Box:', title, content);
};

process.on('uncaughtException', (err) => {
  debugLog('Uncaught Exception:', err.stack || err.message);
});

try {
  app.setAsDefaultProtocolClient('magnet');
} catch {}

const gotTheLock = app.requestSingleInstanceLock();
debugLog('requestSingleInstanceLock returned:', gotTheLock);

if (!gotTheLock) {
  debugLog('Did NOT get lock. Calling app.quit()');
  app.quit();
} else {
  debugLog('Acquired single instance lock successfully!');
  let mainWindow = null;
  let sparePromptWin = null;
  let tray = null;
  let isQuitting = false;
  let serverInstance = null;
  let rpcServerObj = null;
  let appLedger = null;
  let updateTimer = null;

  const appUpdateState = {
    version: app.getVersion(),
    status: app.isPackaged ? 'idle' : 'dev',
    isPackaged: app.isPackaged,
    latestVersion: null,
    progressPercent: 0,
    error: null
  };

  function setupAutoUpdater() {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;
    autoUpdater.logger = {
      info: (...a) => debugLog('[Updater]', ...a),
      warn: (...a) => debugLog('[Updater WARN]', ...a),
      error: (...a) => debugLog('[Updater ERR]', ...a),
      debug: () => {}
    };

    autoUpdater.on('checking-for-update', () => {
      appUpdateState.status = 'checking';
      appUpdateState.error = null;
    });

    autoUpdater.on('update-available', (info) => {
      appUpdateState.status = 'downloading';
      appUpdateState.latestVersion = info?.version || null;
      appUpdateState.progressPercent = 0;
      appUpdateState.error = null;
    });

    autoUpdater.on('update-not-available', () => {
      appUpdateState.status = 'up-to-date';
      appUpdateState.progressPercent = 0;
      appUpdateState.error = null;
    });

    autoUpdater.on('download-progress', (p) => {
      appUpdateState.status = 'downloading';
      appUpdateState.progressPercent = Number(p?.percent || 0);
    });

    autoUpdater.on('update-downloaded', (info) => {
      appUpdateState.status = 'downloaded';
      appUpdateState.latestVersion = info?.version || appUpdateState.latestVersion;
      appUpdateState.progressPercent = 100;
      appUpdateState.error = null;
      updateTrayMenu();
    });

    autoUpdater.on('error', (err) => {
      appUpdateState.status = 'error';
      appUpdateState.error = err?.message || 'Update check failed';
    });
  }

  async function checkForAppUpdates() {
    if (!app.isPackaged) {
      appUpdateState.status = 'dev';
      return { ...appUpdateState };
    }
    if (appUpdateState.status === 'checking' || appUpdateState.status === 'downloading') {
      return { ...appUpdateState };
    }
    try {
      await autoUpdater.checkForUpdates();
    } catch (err) {
      appUpdateState.status = 'error';
      appUpdateState.error = err?.message || 'Update check failed';
    }
    return { ...appUpdateState };
  }

  function installDownloadedUpdate() {
    if (!app.isPackaged || appUpdateState.status !== 'downloaded') {
      return { ok: false, ...appUpdateState };
    }
    isQuitting = true;
    if (sparePromptWin && !sparePromptWin.isDestroyed()) {
      try { sparePromptWin.destroy(); } catch {}
    }
    setImmediate(() => {
      try {
        autoUpdater.quitAndInstall(false, true);
      } catch (err) {
        debugLog('[Updater] quitAndInstall failed:', err.message);
      }
    });
    return { ok: true };
  }

  function findTorrentArg(argv = []) {
    for (const arg of argv) {
      if (typeof arg !== 'string') continue;
      if (arg.startsWith('magnet:')) return arg;
      if (arg.toLowerCase().endsWith('.torrent') && fs.existsSync(arg)) return arg;
    }
    return null;
  }

  app.on('second-instance', (_event, commandLine) => {
    const extInput = findTorrentArg(commandLine);
    if (extInput && rpcServerObj && typeof rpcServerObj.handleExternalInput === 'function') {
      rpcServerObj.handleExternalInput(extInput).catch(() => {});
    } else {
      showAndFocusWindow();
    }
  });

  function showAndFocusWindow() {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
    } else {
      if (!mainWindow.isVisible()) {
        mainWindow.show();
      }
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.show();
      mainWindow.focus();
      mainWindow.flashFrame(false);
    }
  }

  function showWithoutFlashing() {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow({ show: false });
      mainWindow.once('ready-to-show', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.showInactive();
        mainWindow.flashFrame(false);
      });
      return;
    }
    if (!mainWindow.isMinimized() && !mainWindow.isVisible()) {
      mainWindow.showInactive();
    }
    mainWindow.flashFrame(false);
  }

  // 1. Boot Core MDM Daemon
  async function startCoreDaemon() {
    debugLog('startCoreDaemon starting...');
    try {
      const ledger = new DownloadLedger();
      appLedger = ledger;
      const preflight = new PreflightInspector(ledger);
      const server = new RpcServer({
        ledger,
        preflight,
        port: 8765,
        onDownloadIntercepted: (task) => {
          if (task) {
            showWithoutFlashing();
          } else {
            showAndFocusWindow();
          }
        },
        onDownloadPrompt: (promptObj) => {
          openPromptDialog(promptObj);
        },
        onSettingsChanged: (settings) => {
          syncStartupRegistration(settings);
        },
        getAppUpdateState: () => ({ ...appUpdateState }),
        onAppUpdateAction: async (action) => {
          if (action === 'install') return installDownloadedUpdate();
          return checkForAppUpdates();
        },
        onAction: (action, targetPath) => {
          try {
            debugLog('onAction called:', action, targetPath);
            if (action === 'OPEN_EXTERNAL_URL' && targetPath && /^https?:\/\//i.test(targetPath)) {
              shell.openExternal(targetPath).catch(() => {
                spawn('cmd.exe', ['/c', 'start', '""', targetPath], { detached: true, stdio: 'ignore' });
              });
              return;
            }
            const mdmBase = path.join(os.homedir(), 'Downloads', 'MDM');
            let finalTarget = targetPath ? path.normalize(targetPath) : '';

            // If target file doesn't exist directly, check subfolders in MDM base
            if (finalTarget && !fs.existsSync(finalTarget)) {
              const basename = path.basename(finalTarget);
              const pureName = basename.replace(/\s*\(\d+\)\.[^.]+$/, '').replace(/\.[^.]+$/, '');
              const possibleFolders = ['Video', 'Music', 'Programs', 'Compressed', 'Documents', 'General'];
              for (const sub of possibleFolders) {
                const candidate = path.join(mdmBase, sub, basename);
                if (fs.existsSync(candidate)) {
                  finalTarget = candidate;
                  break;
                }
                try {
                  const subDir = path.join(mdmBase, sub);
                  if (fs.existsSync(subDir)) {
                    const dirFiles = fs.readdirSync(subDir);
                    const match = dirFiles.find(f => f.startsWith(pureName) || pureName.startsWith(f.replace(/\.[^.]+$/, '')));
                    if (match) {
                      finalTarget = path.join(subDir, match);
                      break;
                    }
                  }
                } catch {}
              }
            }

            if (action === 'OPEN_FILE') {
              if (finalTarget && fs.existsSync(finalTarget)) {
                debugLog('Opening file:', finalTarget);
                shell.openPath(finalTarget).then(errStr => {
                  if (errStr) {
                    spawn('cmd.exe', ['/c', 'start', '""', finalTarget], { detached: true, stdio: 'ignore' });
                  }
                });
              } else {
                const folder = (finalTarget && fs.existsSync(path.dirname(finalTarget))) ? path.dirname(finalTarget) : mdmBase;
                shell.openPath(folder);
              }
            } else if (action === 'REVEAL_FOLDER') {
              debugLog('Revealing folder for:', finalTarget);
              if (finalTarget && fs.existsSync(finalTarget)) {
                shell.showItemInFolder(finalTarget);
              } else {
                const folder = (finalTarget && fs.existsSync(path.dirname(finalTarget))) ? path.dirname(finalTarget) : mdmBase;
                shell.openPath(folder);
              }
            } else if (action === 'OPEN_MDM_ROOT') {
              shell.openPath(mdmBase);
            }
          } catch (err) {
            debugLog('[MDM Action Error]', err.message);
          }
        }
      });
      rpcServerObj = server;
      serverInstance = await server.start();
      debugLog('serverInstance started successfully');
    } catch (err) {
      debugLog('[MDM Desktop] Core daemon port shared:', err.message);
    }
  }

  function getStartupExecutable() {
    if (app.isPackaged) return process.execPath;
    const customExe = path.join(__dirname, 'node_modules', 'electron', 'dist', 'MDM.exe');
    if (fs.existsSync(customExe)) return customExe;
    return process.execPath;
  }

  function syncStartupRegistration(settings) {
    if (!settings) return;
    const enabled = settings.launchAtStartup !== false;
    const startHidden = settings.startMinimizedAtStartup !== false;
    const launchArgs = app.isPackaged
      ? (startHidden ? ['--hidden'] : [])
      : (startHidden ? [__dirname, '--hidden'] : [__dirname]);
    try {
      app.setLoginItemSettings({
        openAtLogin: enabled,
        openAsHidden: enabled && startHidden,
        path: getStartupExecutable(),
        args: launchArgs
      });
      debugLog('Synced login item settings:', JSON.stringify({ enabled, startHidden }));
    } catch (err) {
      debugLog('Failed to sync login item settings:', err.message);
    }
  }

  function isHiddenStartupLaunch() {
    if (process.argv.includes('--hidden') || process.argv.includes('--startup')) return true;
    try {
      const login = app.getLoginItemSettings();
      return Boolean(login.wasOpenedAsHidden);
    } catch {
      return false;
    }
  }

  // 2. Create Native App Window (Shown normally or kept hidden in tray on startup)
  function createWindow(options = {}) {
    const shouldShow = options.show !== false;
    debugLog('createWindow called, show:', shouldShow);
    const iconPath = getAssetPath('icon.png');

    const isLight = appLedger && appLedger.getSettings().theme === 'light';
    mainWindow = new BrowserWindow({
      width: 1180,
      height: 760,
      minWidth: 640,
      minHeight: 460,
      resizable: true,
      backgroundColor: isLight ? '#F4F5F8' : '#101116',
      autoHideMenuBar: true,
      title: 'MDM - Modern Download Manager',
      icon: iconPath,
      show: shouldShow,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: false,
        webSecurity: false
      }
    });

    // Try loading daemon HTTP, fallback to local HTML
    mainWindow.loadURL('http://127.0.0.1:8765').catch(() => {
      mainWindow.loadFile(path.join(__dirname, 'packages', 'ui', 'index.html'));
    });

    mainWindow.on('show', () => {
      try { mainWindow?.flashFrame(false); } catch {}
    });

    mainWindow.on('focus', () => {
      try { mainWindow?.flashFrame(false); } catch {}
    });

    mainWindow.on('close', (event) => {
      if (!isQuitting) {
        event.preventDefault();
        mainWindow.hide();
      }
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
    });
  }

  function createPromptBrowserWindow(isDup = false) {
    const iconPath = getAssetPath('icon.png');
    const isLight = appLedger && appLedger.getSettings().theme === 'light';
    return new BrowserWindow({
      width: isDup ? 520 : 590,
      height: isDup ? 310 : 370,
      resizable: false,
      minimizable: true,
      maximizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      center: true,
      backgroundColor: isLight ? '#F4F5F8' : '#101116',
      autoHideMenuBar: true,
      title: isDup ? 'Duplicate File Detected' : 'New Download Task',
      icon: iconPath,
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: false,
        webSecurity: false
      }
    });
  }

  function prewarmPromptWindow() {
    if (isQuitting || (sparePromptWin && !sparePromptWin.isDestroyed())) return;
    try {
      const win = createPromptBrowserWindow(false);
      win.on('closed', () => {
        if (sparePromptWin === win) sparePromptWin = null;
      });
      win.loadURL('http://127.0.0.1:8765/dialog.html').catch(() => {});
      sparePromptWin = win;
    } catch {}
  }

  function openPromptDialog(promptObj) {
    debugLog('openPromptDialog called:', promptObj.id, 'isDuplicate:', promptObj.isDuplicate);
    const isDup = Boolean(promptObj.isDuplicate);
    const isLight = appLedger && appLedger.getSettings().theme === 'light';

    let dialogWin = null;
    const reused = Boolean(sparePromptWin && !sparePromptWin.isDestroyed());
    if (reused) {
      dialogWin = sparePromptWin;
      sparePromptWin = null;
      try {
        dialogWin.setBackgroundColor(isLight ? '#F4F5F8' : '#101116');
        dialogWin.setTitle(isDup ? 'Duplicate File Detected' : 'New Download Task');
        dialogWin.setSize(isDup ? 520 : 590, isDup ? 310 : 370);
        dialogWin.center();
      } catch {}
    } else {
      dialogWin = createPromptBrowserWindow(isDup);
    }

    const showNow = () => {
      if (!dialogWin || dialogWin.isDestroyed()) return;
      dialogWin.show();
      dialogWin.focus();
      try { dialogWin.flashFrame(false); } catch {}
    };

    if (reused) {
      dialogWin.webContents.once('did-finish-load', showNow);
    } else {
      dialogWin.once('ready-to-show', showNow);
    }

    const url = `http://127.0.0.1:8765/dialog.html?id=${encodeURIComponent(promptObj.id)}`;
    dialogWin.loadURL(url).catch(() => {
      dialogWin.loadFile(path.join(__dirname, 'packages', 'ui', 'dialog.html'), {
        query: { id: promptObj.id }
      });
    });

    setTimeout(() => prewarmPromptWindow(), 300);
  }

  function updateTrayMenu() {
    if (!tray) return;
    const template = [
      {
        label: 'Open MDM',
        click: () => {
          showAndFocusWindow();
        }
      },
      {
        label: 'Open MDM Downloads Folder',
        click: () => {
          const mdmDir = path.join(os.homedir(), 'Downloads', 'MDM');
          shell.openPath(mdmDir);
        }
      },
      appUpdateState.status === 'downloaded'
        ? {
            label: `Restart & Update (v${appUpdateState.latestVersion || 'new'})`,
            click: () => {
              installDownloadedUpdate();
            }
          }
        : {
            label: 'Check for Updates',
            click: () => {
              checkForAppUpdates();
            }
          },
      { type: 'separator' },
      {
        label: 'Quit MDM',
        click: () => {
          isQuitting = true;
          app.quit();
        }
      }
    ];
    tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  // 3. Create System Tray Icon
  function createTray() {
    try {
      const iconPath = getAssetPath('icon.png');
      tray = new Tray(iconPath);
      tray.setToolTip('MDM - Modern Download Manager');
      updateTrayMenu();
      tray.on('click', () => {
        showAndFocusWindow();
      });
      tray.on('double-click', () => {
        showAndFocusWindow();
      });
    } catch (err) {
      console.warn('[MDM] Tray warning:', err.message);
    }
  }

  app.whenReady().then(async () => {
    debugLog('app.whenReady fired!');
    const startHidden = isHiddenStartupLaunch();
    setupAutoUpdater();
    await startCoreDaemon();
    if (appLedger) {
      syncStartupRegistration(appLedger.getSettings());
    }
    createTray();
    createWindow({ show: !startHidden });
    setTimeout(() => prewarmPromptWindow(), 600);

    if (app.isPackaged) {
      setTimeout(() => checkForAppUpdates(), 5000);
      updateTimer = setInterval(() => checkForAppUpdates(), 6 * 60 * 60 * 1000);
    }

    const startupTorrent = findTorrentArg(process.argv);
    if (startupTorrent && rpcServerObj && typeof rpcServerObj.handleExternalInput === 'function') {
      rpcServerObj.handleExternalInput(startupTorrent).catch(() => {});
    }

    app.on('activate', () => {
      showAndFocusWindow();
    });
  });

  app.on('before-quit', () => {
    isQuitting = true;
    if (updateTimer) {
      clearInterval(updateTimer);
      updateTimer = null;
    }
    if (sparePromptWin && !sparePromptWin.isDestroyed()) {
      try { sparePromptWin.destroy(); } catch {}
    }
  });
}
