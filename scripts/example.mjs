// Starts an example with hot reload, any frontend with any server:
//   node scripts/example.mjs [vue|react] [node|python]
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [web = 'react', server = 'node'] = process.argv.slice(2);
if (!['vue', 'react'].includes(web) || !['node', 'python'].includes(server)) {
  console.error('Usage: npm run example -- [vue|react] [node|python]');
  process.exit(1);
}

const root = resolve(import.meta.dirname, '..');
const local = join(root, '.venv/bin/python');
const python = process.env.SYNCLITH_PYTHON ?? (existsSync(local) ? local : 'python3');
const start = (command, args) =>
  spawn(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, PORT: '8000', DATABASE_PATH: join(root, `examples/${server}/dev.db`) },
  });

const children = [
  server === 'node'
    ? start(process.execPath, ['--watch', 'examples/node/server.ts'])
    : start(python, [
        ...['-m', 'uvicorn', '--app-dir', 'examples/python', 'server:app'],
        ...['--port', '8000', '--reload', '--reload-dir', 'examples/python'],
      ]),
  start('npm', ['run', 'dev', '-w', `@synclith-examples/${web}`]),
];
const stop = () => children.forEach((child) => child.kill());
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const child of children) child.on('exit', stop);
