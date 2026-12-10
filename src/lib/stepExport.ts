import type { StepTubeInput } from '../core/export/stepOcct';

interface Pending {
  resolve: (bytes: Uint8Array) => void;
  reject: (error: Error) => void;
  onProgress?: (stage: string, done: number, total: number) => void;
}

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('../workers/stepWorker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (event: MessageEvent) => {
    const message = event.data as {
      id: number;
      type: 'progress' | 'done' | 'error';
      stage?: string;
      done?: number;
      total?: number;
      bytes?: Uint8Array;
      message?: string;
    };
    const request = pending.get(message.id);
    if (!request) return;
    if (message.type === 'progress') {
      request.onProgress?.(message.stage ?? '', message.done ?? 0, message.total ?? 1);
      return;
    }
    pending.delete(message.id);
    if (message.type === 'done' && message.bytes) request.resolve(message.bytes);
    else request.reject(new Error(message.message ?? 'STEP export failed.'));
  };
  worker.onerror = (event) => {
    for (const request of pending.values()) request.reject(new Error(event.message || 'STEP worker failed.'));
    pending.clear();
    worker = null;
  };
  return worker;
}

/** Build the detailed tube B-rep in a worker (OpenCascade WASM). */
export function exportDetailedStep(
  tubes: StepTubeInput[],
  fileName: string,
  onProgress?: (stage: string, done: number, total: number) => void,
): Promise<Uint8Array> {
  const id = nextId++;
  const w = getWorker();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    w.postMessage({ id, tubes, fileName });
  });
}
