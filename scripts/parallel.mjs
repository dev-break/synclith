// Runs independent commands at the same time and fails if any of them does.
import { spawn } from 'node:child_process';

const results = await Promise.all(
  process.argv.slice(2).map(
    (command) =>
      new Promise((resolve) => {
        spawn(command, { shell: true, stdio: 'inherit' }).on('exit', (code) => resolve(code ?? 1));
      }),
  ),
);
process.exit(Math.max(0, ...results));
