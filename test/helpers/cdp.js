import { once } from 'node:events';
import { createInterface } from 'node:readline';

export async function waitForLine(child, pattern) {
  const lines = createInterface({ input: child.stderr });
  try {
    for await (const line of lines) {
      const match = pattern.exec(line);
      if (match) return match[1];
    }
    throw new Error('process exited before it reported its listening address');
  } finally {
    lines.close();
    child.stderr.resume();
  }
}

export function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
  child.kill('SIGTERM');
  return exited;
}

export async function devtools(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
  const commands = new Map();
  let nextId = 0;
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    const command = commands.get(id);
    if (!command) return;
    commands.delete(id);
    if (error) command.reject(new Error(error.message));
    else command.resolve(result);
  });
  return {
    close: () => socket.close(),
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        commands.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

