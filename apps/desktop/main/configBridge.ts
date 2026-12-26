import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent, type OpenDialogOptions, type WebContents } from 'electron';
import { join } from 'node:path';
import { PICTURE_EXTENSIONS, setArtistPicture } from './artistPictures';
import { ConfigFolder, configDirectory } from './config';

// Connects the config folder (keybindings.json and themes/) to the windows: IPC handlers,
// and a push on the squiggly:config channel whenever what the files contain changes.
export function startConfigFolder(deps: { assertSender(event: IpcMainInvokeEvent): void; windows(): WebContents[] }) {
  const dir = configDirectory(app.isPackaged);
  const config = new ConfigFolder(dir);
  // Handlers exist before the window loads; their answers wait for the first read.
  const ready = (async () => {
    try { await config.start(); } catch (error) { console.error('Config folder unavailable:', error instanceof Error ? error.message : String(error)); }
    config.subscribe(files => { for (const target of deps.windows()) if (!target.isDestroyed()) target.send('squiggly:config', files); });
  })();
  const handle = (channel: string, run: (event: IpcMainInvokeEvent, input: unknown) => unknown) => ipcMain.handle(`squiggly:${channel}`, async (event, input: unknown) => {
    deps.assertSender(event);
    await ready;
    return run(event, input);
  });
  handle('config:read', () => config.read());
  handle('config:open-dir', async () => { const error = await shell.openPath(dir); return error ? { ok: false, error } : { ok: true, value: undefined }; });
  // Asks for a picture and keeps a copy under the artist's name. True once there is a new one,
  // false when nothing was chosen. The picture it replaces goes to the trash.
  const artists = join(dir, 'artists');
  handle('config:choose-artist-picture', async (event, name) => {
    if (typeof name !== 'string' || !name || name.length > 1000) return { ok: false, error: 'That artist could not be found.' };
    const options: OpenDialogOptions = { title: `Picture of ${name}`, buttonLabel: 'Use picture', properties: ['openFile'], filters: [{ name: 'Pictures', extensions: PICTURE_EXTENSIONS }] };
    const owner = BrowserWindow.fromWebContents(event.sender);
    const chosen = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    if (chosen.canceled || !chosen.filePaths[0]) return { ok: true, value: false };
    try { await setArtistPicture(artists, name, chosen.filePaths[0], file => shell.trashItem(file)); }
    catch (error) { return { ok: false, error: `The picture could not be saved. ${error instanceof Error ? error.message : String(error)}` }; }
    return { ok: true, value: true };
  });
  return { dir, artists, close: () => config.close() };
}
