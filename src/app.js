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
// Chequeos de update (2026-12-29, dos canales NO fatales; ninguno usa
// `releases/latest` — se ENUMERAN releases y se busca la más nueva que
// CONTENGA el asset, para que releases nuevas sin ese asset no rompan nada):
// 1) SELF-UPDATE de Electron vía `latest.yml`: última release de este repo
//    (package.json → VoxeliteLauncher-Deprecated) que contenga latest.yml →
//    su exe (reemplaza al viejo electron-updater, que exigía latest.yml en
//    `releases/latest` y moría en el splash si la release más nueva no lo
//    tenía).
// 2) MIGRACIÓN a Java: última release de ImSanty/VoxeliteLauncher que
//    contenga `*win*.msi` (convención X4 del port Java) → se instala
//    DESACOPLENDO este proceso, se desinstala a sí mismo y relanza el Java.
// No-fatal en ambos: sin releases, 404, red caída o parse roto →
// `update-not-available` y el launcher abre igual (nunca cierra el app).
// ---------------------------------------------------------------------------
const JAVA_REPO = 'ImSanty/VoxeliteLauncher';
const SELF_REPO = pkg.repository.url
  .replace('git+', '')
  .replace('.git', '')
  .replace('https://github.com/', '');
const TEMP_DIR = process.env.TEMP || process.env.USERPROFILE || '.';
const MIGRATION_LOG = path.join(TEMP_DIR, 'voxelite-migration.log');
const JAVA_EXE = path.join(process.env.LOCALAPPDATA || '.', 'VoxeliteLauncher', 'VoxeliteLauncher.exe');

function sendToSplash(channel, ...args) {
  const win = UpdateWindow.getWindow();
  if (win) win.webContents.send(channel, ...args);
}

/** Releases estables del repo (más nuevas primero; fuera draft/prerelease). */
async function ghReleases(repo) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await nodeFetch(`https://api.github.com/repos/${repo}/releases?per_page=30`, {
      headers: { 'User-Agent': 'voxelite-launcher', Accept: 'application/vnd.github+json' },
      signal: controller.signal
    });
    if (!res.ok) return []; // 404: repo sin releases → sin actualización
    const list = await res.json();
    return Array.isArray(list) ? list.filter((r) => !r.draft && !r.prerelease) : [];
  } finally {
    clearTimeout(timer);
  }
}

/** Última release (más nueva primero) que contenga un asset que matchee el predicado. */
async function latestReleaseWithAsset(repo, predicate) {
  for (const release of await ghReleases(repo)) {
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const asset = assets.find(predicate);
    if (asset) return { release, asset };
  }
  return null;
}

/** Comparación de versiones numéricas (major.minor.patch…). */
function isNewer(latest, current) {
  const a = String(latest).split('.').map((n) => parseInt(n, 10) || 0);
  const b = String(current).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

/**
 * Self-update de Electron vía `latest.yml` (reemplaza al viejo
 * electron-updater): última release de SELF_REPO que contenga latest.yml →
 * parse de version/path → si es más nueva que la actual, el exe de ahí.
 */
async function checkSelfUpdate() {
  const found = await latestReleaseWithAsset(SELF_REPO, (a) => (a.name || '').toLowerCase() === 'latest.yml');
  if (!found) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let yml;
  try {
    const res = await nodeFetch(found.asset.browser_download_url, { signal: controller.signal });
    if (!res.ok) return null;
    yml = await res.text();
  } finally {
    clearTimeout(timer);
  }
  const version = ((yml.match(/^version:\s*(.+)$/m) || [])[1] || '').trim();
  const pathName = ((yml.match(/^\s*path:\s*(.+)$/m) || [])[1] || '').trim();
  if (!version || !pathName || !isNewer(version, pkg.version)) return null;
  const exe = (found.release.assets || []).find((a) => a.name === pathName);
  return exe ? { version, url: exe.browser_download_url } : null;
}

/** Última release del launcher Java con asset MSI win (null si no hay). */
async function latestJavaInstaller() {
  const found = await latestReleaseWithAsset(JAVA_REPO, (a) => {
    const name = (a.name || '').toLowerCase();
    return name.endsWith('.msi') && name.includes('win');
  });
  return found ? { tag: found.release.tag_name || '', url: found.asset.browser_download_url } : null;
}

/** Descarga a %TEMP%/<fileName> con progreso real (bytes leídos vs content-length). */
async function downloadInstaller(url, onProgress, fileName) {
  const dest = path.join(TEMP_DIR, fileName);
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
 * Corre powershell FUERA del árbol del app: `cmd /c start` (huérfano,
 * sobrevive al quit) + `-EncodedCommand` base64 UTF-16 (sin quoting fragile
 * ni codepage — el `ü` del path viaja intacto).
 * BUG fix 2026-12-29 (prueba del usuario con 1.2.1: detecta, descarga y se
 * cierra sin instalar): `detached:true` ROMPE la entrega del -Command (el
 * child salía exit 0 sin ejecutar nada — reproducible in/out of sandbox) y
 * sin detached el child moría al exit del padre.
 */
function runDetached(lines) {
  const b64 = Buffer.from(lines.join(';'), 'utf16le').toString('base64');
  spawn('cmd.exe', ['/c', 'start', '', 'powershell.exe', '-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', b64], {
    stdio: 'ignore'
  }).unref();
}

/** Espera a que nuestro PID termine (60s máx): instaladores/uninstaller NSIS no pueden tocar archivos con el app vivo. */
function waitPidExit() {
  const pid = process.pid;
  return [
    `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    `$w=0;while($p -and $w -lt 120){Start-Sleep -Milliseconds 500;$w++;$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue}`,
    'Start-Sleep -Seconds 2'
  ];
}

/** Self-update de Electron: NSIS oneClick /S (runAfterFinish relanza la versión nueva). */
function startSelfUpdate(exePath) {
  const q = (p) => p.replace(/'/g, '');
  runDetached([
    ...waitPidExit(),
    `Start-Process '${q(exePath)}' -ArgumentList '/S' -Wait`,
    `Remove-Item -Force '${q(exePath)}' -ErrorAction SilentlyContinue`
  ]);
}

/**
 * Instala + desinstala desacoplado (mismo patrón probado del UpdateChecker
 * Java 2026-12-19): espera a que este PID termine, corre msiexec /passive,
 * si instala OK desinstala este launcher (uninstaller del directorio de
 * instalación, fallback cualquier Uninstall*.exe) y relanza el Java; si la
 * instalación FALLA relanza este mismo launcher (nada queda a medias).
 */
function startMigration(msiPath) {
  const q = (p) => p.replace(/'/g, '');
  const installDir = path.dirname(process.execPath);
  runDetached([
    ...waitPidExit(),
    `$r=Start-Process msiexec.exe -ArgumentList '/i','${q(msiPath)}','/passive','/norestart','/L*v','${q(MIGRATION_LOG)}' -PassThru -Wait`,
    'if($r.ExitCode -eq 0){',
    `$dir='${q(installDir)}'`,
    `$u=Join-Path $dir 'Uninstall VoxeliteLauncher.exe'`,
    `if(-not (Test-Path $u)){$f=Get-ChildItem -Path $dir -Filter 'Uninstall*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1; if($f){$u=$f.FullName}}`,
    `if($u -and (Test-Path $u)){Start-Process -FilePath $u -ArgumentList '/S','/currentuser' -Wait}`,
    `if(Test-Path '${q(JAVA_EXE)}'){Start-Process '${q(JAVA_EXE)}'}`,
    `}else{Start-Process '${q(process.execPath)}'}`,
    `Remove-Item -Force '${q(msiPath)}' -ErrorAction SilentlyContinue`
  ]);
}

ipcMain.handle('update-app', async () => {
  if (!app.isPackaged) {
    // Equivalente al guard `!app.isPackaged` del original: en dev no se chequea.
    sendToSplash('update-not-available');
    return;
  }
  const progress = (transferred, total) =>
    sendToSplash('download-progress', { transferred, total });
  // 1) Self-update de Electron (canal latest.yml en el repo propio)
  try {
    const selfUpdate = await checkSelfUpdate();
    if (selfUpdate) {
      sendToSplash('updateAvailable');
      const exe = await downloadInstaller(selfUpdate.url, progress, 'voxelite-selfupdate.exe');
      startSelfUpdate(exe);
      app.quit();
      return;
    }
  } catch (err) {
    console.error('[Update] self-check falló (no-fatal):', err && err.message);
  }
  // 2) Migración a Java (canal MSI win en el repo del launcher actual)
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
  try {
    const msi = await downloadInstaller(release.url, progress, 'voxelite-migration.msi');
    startMigration(msi);
    app.quit();
  } catch (err) {
    sendToSplash('error', { message: (err && err.message) || String(err) });
  }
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
