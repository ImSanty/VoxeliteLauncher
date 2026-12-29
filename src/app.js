/**
 * @author Luuxis
 * @license CC-BY-NC 4.0 - https://creativecommons.org/licenses/by-nc/4.0
 */

const { app, ipcMain } = require('electron');
const { Microsoft } = require('./assets/js/minecraft-core/Index.js');
const nodeFetch = require('node-fetch');
const { spawn } = require('child_process');

const path = require('path');
const fs = require('fs');

const UpdateWindow = require('./assets/js/windows/updateWindow.js');
const MainWindow = require('./assets/js/windows/mainWindow.js');
const ConsoleWindow = require('./assets/js/windows/consoleWindow.js');

const pkg = require('../package.json');

app.on('ready', () => {
  UpdateWindow.createWindow();
});

ipcMain.on('update-window-close', () => {
  UpdateWindow.destroyWindow();
});

ipcMain.on('update-window-dev-tools', () => {
  const win = UpdateWindow.getWindow();
  if (win) win.webContents.openDevTools({ mode: 'detach' });
});

ipcMain.on('update-window-progress-load', () => {
  const win = UpdateWindow.getWindow();
  if (win) win.setProgressBar(2);
});

ipcMain.on('update-window-progress', (event, arg) => {
  const win = UpdateWindow.getWindow();
  if (win) win.setProgressBar(arg.progress / arg.size);
});

// ---------------------------------------------------------------------------
// Migración al launcher Java (2026-12-29): este launcher Electron ya NO se
// auto-actualiza (fuera electron-updater/quitAndInstall). El chequeo busca la
// última release del launcher Java (ImSanty/VoxeliteLauncher — el repo de
// GitHub ahora es el proyecto Java; asset `*win*.msi`, misma convención X4 que
// el UpdateChecker del port Java), lo descarga, instala DESACOPLENDO este
// proceso y se desinstala a sí mismo; al terminar relanza el Java instalado
// (paridad runAfterFinish). El chequeo es no-fatal: sin release, 404, red
// caída o parse roto → `update-not-available` y el launcher abre igual
// (nunca cierra el app, misma filosofía del port Java).
// ---------------------------------------------------------------------------
const JAVA_REPO = 'ImSanty/VoxeliteLauncher';
const TEMP_DIR = process.env.TEMP || process.env.USERPROFILE || '.';
const MIGRATION_LOG = path.join(TEMP_DIR, 'voxelite-migration.log');
const JAVA_EXE = path.join(process.env.LOCALAPPDATA || '.', 'VoxeliteLauncher', 'VoxeliteLauncher.exe');

function sendToSplash(channel, ...args) {
  const win = UpdateWindow.getWindow();
  if (win) win.webContents.send(channel, ...args);
}

/** Última release del launcher Java con asset MSI win (null si no hay). */
async function latestJavaInstaller() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await nodeFetch(`https://api.github.com/repos/${JAVA_REPO}/releases/latest`, {
      headers: { 'User-Agent': 'voxelite-launcher', Accept: 'application/vnd.github+json' },
      signal: controller.signal
    });
    if (!res.ok) return null; // 404: repo sin releases → sin actualización
    const release = await res.json();
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const asset = assets.find((a) => {
      const name = (a.name || '').toLowerCase();
      return name.endsWith('.msi') && name.includes('win');
    });
    return asset ? { tag: release.tag_name || '', url: asset.browser_download_url } : null;
  } finally {
    clearTimeout(timer);
  }
}

/** Descarga el MSI a %TEMP% con progreso real (bytes leídos vs content-length). */
async function downloadInstaller(url, onProgress) {
  const dest = path.join(TEMP_DIR, 'voxelite-migration.msi');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 600000);
  try {
    const res = await nodeFetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const total = parseInt(res.headers.get('content-length') || '0', 10);
    let transferred = 0;
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(dest);
      out.on('error', reject);
      out.on('finish', resolve);
      res.body.on('data', (chunk) => {
        transferred += chunk.length;
        onProgress(transferred, total);
      });
      res.body.on('error', reject);
      res.body.pipe(out);
    });
    return dest;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Instala + desinstala desacoplado (mismo patrón probado del UpdateChecker
 * Java 2026-12-19): powershell espera a que este PID termine (el uninstaller
 * NSIS no puede borrar archivos con el app vivo), corre msiexec /passive,
 * si instala OK desinstala este launcher (uninstaller del directorio de
 * instalación, fallback cualquier Uninstall*.exe) y relanza el Java; si la
 * instalación FALLA relanza este mismo launcher (nada queda a medias).
 * Lanzamiento: `cmd /c start` + `-EncodedCommand` base64 UTF-16.
 */
function startMigration(msiPath) {
  const pid = process.pid;
  const q = (p) => p.replace(/'/g, '');
  const installDir = path.dirname(process.execPath);
  const cmd = [
    `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    `$w=0;while($p -and $w -lt 120){Start-Sleep -Milliseconds 500;$w++;$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue}`,
    'Start-Sleep -Seconds 2',
    `$r=Start-Process msiexec.exe -ArgumentList '/i','${q(msiPath)}','/passive','/norestart','/L*v','${q(MIGRATION_LOG)}' -PassThru -Wait`,
    'if($r.ExitCode -eq 0){',
    `$dir='${q(installDir)}'`,
    `$u=Join-Path $dir 'Uninstall VoxeliteLauncher.exe'`,
    `if(-not (Test-Path $u)){$f=Get-ChildItem -Path $dir -Filter 'Uninstall*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1; if($f){$u=$f.FullName}}`,
    `if($u -and (Test-Path $u)){Start-Process -FilePath $u -ArgumentList '/S','/currentuser' -Wait}`,
    `if(Test-Path '${q(JAVA_EXE)}'){Start-Process '${q(JAVA_EXE)}'}`,
    `}else{Start-Process '${q(process.execPath)}'}`,
    `Remove-Item -Force '${q(msiPath)}' -ErrorAction SilentlyContinue`
  ].join(';');
  // BUG fix 2026-12-29 (prueba del usuario con 1.2.1: detecta, descarga y se
  // cierra sin instalar): `detached:true` ROMPE la entrega del -Command (el
  // child salía exit 0 sin ejecutar nada — reproducible in/out of sandbox) y
  // sin detached el child moría al exit del padre. Fix verificado: `cmd /c
  // start` deja el powershell huérfano (fuera del árbol, sobrevive al quit) y
  // `-EncodedCommand` base64 UTF-16 evita el quoting fragile y el codepage
  // (el `ü` del path viaja intacto; mejor que los wide strings de -Command).
  const b64 = Buffer.from(cmd, 'utf16le').toString('base64');
  spawn('cmd.exe', ['/c', 'start', '', 'powershell.exe', '-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', b64], {
    stdio: 'ignore'
  }).unref();
}

ipcMain.handle('update-app', async () => {
  if (!app.isPackaged) {
    // Equivalente al guard `!app.isPackaged` del original: en dev no se chequea.
    sendToSplash('update-not-available');
    return;
  }
  let release = null;
  try {
    release = await latestJavaInstaller();
  } catch (err) {
    console.error('[Migration] check falló (no-fatal):', err && err.message);
  }
  if (!release || !release.url) {
    sendToSplash('update-not-available');
    return;
  }
  sendToSplash('updateAvailable');
  let msi;
  try {
    msi = await downloadInstaller(release.url, (transferred, total) => {
      sendToSplash('download-progress', { transferred, total });
    });
  } catch (err) {
    sendToSplash('error', { message: (err && err.message) || String(err) });
    return;
  }
  startMigration(msi);
  app.quit();
});

ipcMain.on('main-window-open', () => {
  MainWindow.createWindow();
});

ipcMain.on('main-window-dev-tools', () => {
  const win = MainWindow.getWindow();
  if (win) win.webContents.openDevTools({ mode: 'detach' });
});

ipcMain.on('main-window-dev-tools-close', () => {
  const win = MainWindow.getWindow();
  if (win) win.webContents.closeDevTools();
});

ipcMain.on('main-window-close', () => {
  MainWindow.destroyWindow();
});

ipcMain.on('main-window-reload', () => {
  const win = MainWindow.getWindow();
  if (win) win.reload();
});

ipcMain.on('main-window-progress', (event, arg) => {
  const win = MainWindow.getWindow();
  if (win) win.setProgressBar(arg.progress / arg.size);
});

ipcMain.on('main-window-progress-reset', () => {
  const win = MainWindow.getWindow();
  if (win) win.setProgressBar(-1);
});

ipcMain.on('main-window-progress-load', () => {
  const win = MainWindow.getWindow();
  if (win) win.setProgressBar(2);
});

ipcMain.on('main-window-maximize', () => {
  const win = MainWindow.getWindow();
  if (win) {
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  }
});

ipcMain.on('main-window-minimize', () => {
  const win = MainWindow.getWindow();
  if (win) win.minimize();
});

ipcMain.handle('appData', async () => {
  return app.getPath('userData');
});

ipcMain.handle('microsoft-auth', async (event, arg) => {
  return await new Microsoft().getAuth();
});

ipcMain.handle('Microsoft-window', async (event, client_id) => {
  return await new Microsoft(client_id).getAuth();
});

ipcMain.on('console-window-open', () => {
  ConsoleWindow.createWindow();
});

ipcMain.on('console-window-close', () => {
  ConsoleWindow.destroyWindow();
});

ipcMain.on('console-window-dev-tools', () => {
  const win = ConsoleWindow.getWindow();
  if (win) win.webContents.openDevTools({ mode: 'detach' });
});

ipcMain.handle('database-path', async (event, arg) => {
  return path.join(app.getPath('userData'), 'database');
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

const migrateLegacyDatabase = async () => {
  const userDataPath = app.getPath('userData');
  const legacyDbPath = path.join(userDataPath, 'database.sqlite');
  const newDbDir = path.join(userDataPath, 'database');

  if (fs.existsSync(legacyDbPath)) {
    console.log('[Migration] Legacy SQLite database found. Ready for migration.');
    if (!fs.existsSync(newDbDir)) {
      fs.mkdirSync(newDbDir, { recursive: true });
    }
  }
};

migrateLegacyDatabase().catch(err => console.error('[Migration Error]', err));
