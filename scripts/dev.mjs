import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(rootDir, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envPath);
}

const isWin = process.platform === 'win32';
const tscBin = path.join(rootDir, 'node_modules', '.bin', isWin ? 'tsc.cmd' : 'tsc');
const viteBin = path.join(rootDir, 'node_modules', '.bin', isWin ? 'vite.cmd' : 'vite');

// Compile server once so dist/server/index.js exists before node --watch starts
const initialBuild = spawnSync(tscBin, ['-p', 'tsconfig.json'], {
  cwd: rootDir,
  stdio: 'inherit',
  shell: isWin,
});

if (initialBuild.status !== 0) {
  process.exit(initialBuild.status ?? 1);
}

const children = [
  spawn(tscBin, ['-p', 'tsconfig.json', '--watch', '--preserveWatchOutput'], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: isWin,
  }),
  spawn(process.execPath, ['--watch', 'dist/server/index.js'], {
    cwd: rootDir,
    stdio: 'inherit',
    env: process.env,
  }),
  spawn(viteBin, [], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: isWin,
    env: process.env,
  }),
];

function shutdown(signal) {
  for (const child of children) {
    if (!child.killed) {
      child.kill(signal);
    }
  }
}

process.on('SIGINT', () => {
  shutdown('SIGINT');
  process.exit(0);
});

process.on('SIGTERM', () => {
  shutdown('SIGTERM');
  process.exit(0);
});

for (const child of children) {
  child.on('exit', (code) => {
    if (code && code !== 0) {
      shutdown('SIGTERM');
      process.exit(code);
    }
  });
}
