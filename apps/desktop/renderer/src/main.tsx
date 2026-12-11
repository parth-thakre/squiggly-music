import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/young-serif/400.css';
import '@fontsource-variable/familjen-grotesk/index.css';
import './app/app.css';
import './app/shell.css';
import './app/editorial.css';
import './app/grids.css';
import './app/library-shell.css';
import './app/deck.css';
import { App } from './app/App';
import { Mini } from './app/Mini';
import { startExtensions } from './app/extensions';
import { startSystemMedia } from './app/systemMedia';

// The desktop mini player is a second window running the same renderer.
const mini = window.squiggly?.window.isMini === true;
// Extensions run in both windows; the mini player shows their deck slots and runs their keys.
startExtensions();
// The Windows and macOS media controls, hosted by the main window only.
startSystemMedia();
createRoot(document.getElementById('root')!).render(<StrictMode>{mini ? <Mini /> : <App />}</StrictMode>);
