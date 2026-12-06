import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import '@capra/theme/base.css';
import '@capra/icons/styles.css';
import '@capra/core/styles.css';
import App from './App';
import './App.css';
import { installThemeBridge } from './host-theme';
import { basePath } from './lib/env';

installThemeBridge();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter basename={basePath()}>
      <App />
    </BrowserRouter>
  </StrictMode>,
);
