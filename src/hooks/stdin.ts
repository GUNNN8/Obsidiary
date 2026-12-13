/**
 * Bounded, timeout-safe stdin JSON reader shared across all host Hook CLIs.
 * Fast-returns `{}` on interactive TTY or empty stdin, caps payload size to prevent
 * OOM/ReDoS, rejects malformed/non-object/oversized payloads so callers fail open
 * cleanly without executing hook side effects, and never hangs on an unclosed pipe.
 */
export async function readHookStdinJson<T extends object = Record<string, unknown>>(
  options?: { maxBytes?: number; timeoutMs?: number },
): Promise<T> {
  if (process.stdin.isTTY) {
    return {} as T;
  }
  const maxBytes = options?.maxBytes ?? 512 * 1024;
  const timeoutMs = options?.timeoutMs ?? 1200;

  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onError);
      try {
        process.stdin.pause();
      } catch {
        // ignore
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const finish = (rawText: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      const trimmed = rawText.trim();
      if (!trimmed) {
        resolve({} as T);
        return;
      }
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolve(parsed as T);
          return;
        }
        reject(new Error('Hook stdin JSON payload must be a plain object'));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (totalBytes + buf.length > maxBytes) {
        fail(new Error(`Hook stdin payload exceeds ${maxBytes} bytes`));
        return;
      }
      totalBytes += buf.length;
      chunks.push(buf);
    };

    const onEnd = () => {
      finish(Buffer.concat(chunks).toString('utf8'));
    };

    const onError = (err: Error) => {
      fail(err);
    };

    const timer = setTimeout(() => {
      finish(Buffer.concat(chunks).toString('utf8'));
    }, timeoutMs);
    timer.unref?.();

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
    process.stdin.resume();
  });
}
