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

import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../../');
// Lets concurrent local checkouts run the harness side by side.
const port = Number(process.env.AGENTICO_SCENE_PORT ?? 9871);

export default defineConfig({
  testDir: __dirname,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  outputDir: path.resolve(
    __dirname,
    '../../../test-results',
    port === 9871 ? 'screenshots' : `screenshots-${port}`,
  ),
  use: {
    baseURL: `http://localhost:${port}`,
  },
  webServer: {
    command: `node ${path.join(repoRoot, 'node_modules/vite/bin/vite.js')} --port ${port} --strictPort`,
    cwd: __dirname,
    // A closed loopback port can stall Playwright's preflight on WSL.
    // Wait for this checkout's Vite process to announce its listener.
    wait: { stdout: new RegExp(`Local:.*:${port}/`) },
    timeout: 30_000,
  },
});
