/**
 * @author Luuxis
 * @license CC-BY-NC 4.0 - https://creativecommons.org/licenses/by-nc/4.0
 */

const { ipcRenderer } = require('electron');
const os = require('os');
import { config } from './utils.js';

class Splash {
  constructor() {
    this.splash = document.querySelector('.splash');
    this.splashMessage = document.querySelector('.splash-message');
    this.splashAuthor = document.querySelector('.splash-author');
    this.message = document.querySelector('.message');
    this.progress = document.querySelector('.progress');
    document.addEventListener('DOMContentLoaded', async () => {
      document.body.classList.remove('dark', 'light');
      document.body.classList.add('global');
      if (process.platform == 'win32')
        ipcRenderer.send('update-window-progress-load');
      this.startAnimation();
    });
  }

  async startAnimation() {
    let splashes = [{ message: 'Voxelite Launcher', author: 'SantiAgüero :)' }];
    let splash = splashes[Math.floor(Math.random() * splashes.length)];
    this.splashMessage.textContent = splash.message;
    this.splashAuthor.children[0].textContent = '@' + splash.author;
    await sleep(100);
    document.querySelector('#splash').style.display = 'block';
    await sleep(500);
    this.splash.classList.add('opacity');
    await sleep(500);
    this.splash.classList.add('translate');
    this.splashMessage.classList.add('opacity');
    this.splashAuthor.classList.add('opacity');
    this.message.classList.add('opacity');
    await sleep(1000);
    this.checkUpdate();
  }

  async checkUpdate() {
    this.setStatus(`Buscando actualizaciones...`);

    ipcRenderer
      .invoke('update-app')
      .then()
      .catch((err) => {
        const errorMessage = (err && err.message) || JSON.stringify(err);
        return this.shutdown(
          `Error al buscar actualizaciones:<br>${errorMessage}`
        );
      });

    ipcRenderer.on('updateAvailable', () => {
      this.setStatus(`Actualizacion disponible!`);
      // La migración es Windows/MSI (único asset del launcher Java); el
      // download lo corre el main process → acá solo se muestra el progreso.
      if (os.platform() == 'win32') this.toggleProgress();
    });

    ipcRenderer.on('error', (event, err) => {
      if (err) return this.shutdown(`${err.message}`);
    });

    ipcRenderer.on('download-progress', (event, progress) => {
      ipcRenderer.send('update-window-progress', {
        progress: progress.transferred,
        size: progress.total
      });
      this.setProgress(progress.transferred, progress.total);
    });

    ipcRenderer.on('update-not-available', () => {
      console.error('No hay actualizaciones disponibles');
      this.maintenanceCheck();
    });
  }

  async maintenanceCheck() {
    config
      .GetConfig()
      .then((res) => {
        if (res.maintenance) return this.shutdown(res.maintenance_message);
        this.startLauncher();
      })
      .catch((e) => {
        console.error(e);
        return this.shutdown(
          'No se detecto una conexion a internet,<br>Intente de nuevo mas tarde.'
        );
      });
  }

  startLauncher() {
    this.setStatus(`Inciando el launcher`);
    ipcRenderer.send('main-window-open');
    ipcRenderer.send('update-window-close');
  }

  shutdown(text) {
    this.setStatus(`${text}<br>Finalizando en 5s`);
    let i = 4;
    setInterval(() => {
      this.setStatus(`${text}<br>Finalizando en ${i--}s`);
      if (i < 0) ipcRenderer.send('update-window-close');
    }, 1000);
  }

  setStatus(text) {
    this.message.innerHTML = text;
  }

  toggleProgress() {
    if (this.progress.classList.toggle('show')) this.setProgress(0, 1);
  }

  setProgress(value, max) {
    this.progress.value = value;
    this.progress.max = max;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey && e.shiftKey && e.keyCode == 73) || e.keyCode == 123) {
    ipcRenderer.send('update-window-dev-tools');
  }
});
new Splash();
