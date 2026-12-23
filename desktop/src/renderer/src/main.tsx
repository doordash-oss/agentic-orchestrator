/*
Copyright 2026 DoorDash, Inc.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import SettingsWindow from './SettingsWindow';
import { applyBootTheme } from './hooks';

import './styles/tokens.css';
import './styles/app.css';
// Settings rules follow app.css so the shared control families below override them as before.
import './styles/settings.css';
import './styles/sidebar.css';
import './styles/controls.css';
import './styles/connection.css';
import './styles/supervisor-welcome.css';
import './styles/supervisor-margin.css';
import './styles/conversation-reading.css';
import './styles/phase-handoff.css';
import './styles/supervisor-direct.css';
import './styles/repository-preparation.css';
import './styles/run-evidence.css';
import './styles/evidence-viewer.css';
import './styles/recorded-session.css';
import './styles/review-document.css';
import './styles/look.css';
import './styles/changes.css';
import './styles/review-feedback.css';
import './styles/operations.css';
import './styles/delivery.css';
import './styles/delivery-summary.css';
import './styles/delivery-publish.css';
import './styles/delivery-sheets.css';
import './styles/passes.css';
import './styles/recovery.css';
import './styles/config-editor.css';

// Set before first paint so platform-conditional CSS (Bench material,
// traffic-light drag region) never flashes the wrong variant.
document.documentElement.dataset['platform'] = window.agentico.platform;
// Likewise the appearance, so the document agrees with the native background.
applyBootTheme();

const container = document.getElementById('root');
if (container === null) {
  throw new Error('Renderer bootstrap failed: #root missing.');
}

// One entry point, two roots: the window's purpose arrives as a constructor
// argument through the preload, so the right root mounts on the first render.
const Root = window.agentico.windowPurpose === 'settings' ? SettingsWindow : App;

createRoot(container).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);
