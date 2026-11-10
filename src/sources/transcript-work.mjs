// Cooperative native reads for repair work. A paused operation owns no source
// descriptor. The caller publishes its staged index only after work completes.
import { openSync, closeSync, readSync, statSync } from 'node:fs';
const stamp = s => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;

export function sourceWork(path, run) {
  const initial = stamp(statSync(path));
  let request, done = false, failure, value, closed = false, stepping = false;
  let notify;
  const changed = () => { notify?.(); notify = undefined; };
  const read = (at, length) => {
    if (closed) return Promise.reject(new Error('Repair cursor is closed'));
    if (!length) return Promise.resolve(Buffer.alloc(0));
    return new Promise((resolve, reject) => {
      request = { at, length, received: 0, buffer: Buffer.allocUnsafe(length), resolve, reject };
      changed();
    });
  };
  const finished = Promise.resolve().then(() => run(read)).then(result => { value = result; done = true; changed(); }, error => { failure = error; done = true; changed(); });
  return {
    async step(maxBytes) {
      if (closed) throw new Error('Repair cursor is closed');
      if (stepping) throw new Error('Repair step already in progress');
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid repair byte allowance');
      stepping = true;
      let bytesRead = 0;
      try {
        while (!done) {
          if (!request) { await new Promise(resolve => { notify = resolve; }); continue; }
          if (stamp(statSync(path)) !== initial) throw new Error('Source changed during repair');
          if (bytesRead === maxBytes) return { kind: 'pending', bytesRead };
          const next = request, length = Math.min(65536, maxBytes - bytesRead, next.length - next.received);
          const fd = openSync(path, 'r');
          let n;
          try { n = readSync(fd, next.buffer, next.received, length, next.at + next.received); }
          finally { closeSync(fd); }
          bytesRead += n; next.received += n;
          if (n !== length) throw new Error('Source changed during repair');
          if (next.received === next.length) { request = undefined; next.resolve(next.buffer); }
        }
        if (failure) throw failure;
        if (stamp(statSync(path)) !== initial) throw new Error('Source changed during repair');
        return { kind: 'done', bytesRead, value };
      } catch (error) {
        closed = true; request?.reject(error); request = undefined; changed();
        await finished;
        throw error;
      } finally { stepping = false; }
    },
    async close() {
      closed = true; request?.reject(new Error('Repair cursor is closed')); request = undefined; changed();
      await finished;
    },
  };
}
