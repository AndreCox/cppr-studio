import opencascade from 'opencascade.js/dist/opencascade.wasm.js';
import wasmUrl from 'opencascade.js/dist/opencascade.wasm.wasm?url';
import { buildDetailedStep, type StepTubeInput } from '../core/export/stepOcct';

let ocPromise: Promise<any> | null = null;

async function getOcct(onLoadProgress?: (stage: string) => void) {
  if (!ocPromise) {
    ocPromise = (async () => {
      onLoadProgress?.('Downloading CAD kernel');
      const res = await fetch(wasmUrl);
      if (!res.ok) throw new Error(`Failed to fetch OpenCascade WASM (${res.status}).`);
      const wasmBinary = new Uint8Array(await res.arrayBuffer());
      onLoadProgress?.('Initializing CAD kernel');
      return opencascade({ wasmBinary } as Parameters<typeof opencascade>[0]);
    })().catch((err) => {
      ocPromise = null;
      throw err;
    });
  }
  return ocPromise;
}

self.onmessage = async (event: MessageEvent) => {
  const { id, tubes, fileName } = event.data as { id: number; tubes: StepTubeInput[]; fileName: string };
  try {
    self.postMessage({ id, type: 'progress', stage: 'Loading CAD kernel', done: 0, total: 1 });
    const oc = await getOcct((stage) => {
      self.postMessage({ id, type: 'progress', stage, done: 0, total: 1 });
    });
    self.postMessage({ id, type: 'progress', stage: 'Cutting tube', done: 0, total: 1 });
    const bytes = buildDetailedStep(oc, tubes, fileName, (done, total) => {
      self.postMessage({ id, type: 'progress', stage: 'Cutting tube', done, total });
    });
    self.postMessage({ id, type: 'done', bytes }, { transfer: [bytes.buffer] });
  } catch (error) {
    self.postMessage({ id, type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
