// Starts one demo application with hot reload: node scripts/dev.mjs [optimized|baseline]
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const name = process.argv[2] ?? 'optimized';
const ports = { baseline: 8101, optimized: 8102 };
if (!Object.hasOwn(ports, name)) {
  console.error(`Unknown application "${name}". Use "baseline" or "optimized".`);
  process.exit(1);
}

const root = resolve(import.meta.dirname, '..');
const local = join(root, '.venv/bin/python');
const python = process.env.SYNCLITH_PYTHON ?? (existsSync(local) ? local : 'python3');
const start = (command, args, env = {}) =>
  spawn(command, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } });

const children = [
  start(
    python,
    [
      ...['-m', 'uvicorn', '--app-dir', `apps/${name}/server`, 'main:app'],
      ...[
        '--port',
        String(ports[name]),
        '--reload',
        '--reload-dir',
        'apps',
        '--reload-dir',
        'packages/server/src',
      ],
    ],
    { DATABASE_PATH: join(root, `apps/${name}/dev.db`) },
  ),
  start('npm', ['run', 'dev', '-w', `@halden/${name}-web`]),
];
if (name === 'optimized') {
  for (const library of ['client', 'vue']) {
    const project = `packages/${library}/tsconfig.build.json`;
    children.push(start('npx', ['tsc', '-p', project, '--watch', '--preserveWatchOutput']));
  }
}

const stop = () => children.forEach((child) => child.kill());
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const child of children) child.on('exit', stop);
