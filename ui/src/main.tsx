import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App.js';
import './styles.css';

window.addEventListener('error', (e) => {
  const root = document.getElementById('root');
  if (root && !root.innerHTML) {
    root.innerHTML = `<pre style="color:#f87171;padding:16px;white-space:pre-wrap;">Runtime Error: ${e.message}</pre>`;
  }
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
