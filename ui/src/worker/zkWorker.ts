import type {
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from '../../../src/proofWorkerTypes.js';

function sendDebug(
  level: 'info' | 'warn' | 'error',
  message: string,
  stack?: string
) {
  const out: WorkerOutboundMessage = {
    type: 'DEBUG',
    log: {
      source: 'worker',
      level,
      message,
      stack,
      timestamp: new Date().toISOString(),
    },
  };
  self.postMessage(out);
}

self.addEventListener('error', (ev) => {
  sendDebug(
    'error',
    `Worker uncaught error: ${ev.message} (${ev.filename}:${ev.lineno}:${ev.colno})`,
    ev.error?.stack
  );
});

self.addEventListener('unhandledrejection', (ev) => {
  const reason = ev.reason;
  sendDebug(
    'error',
    `Worker unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`,
    reason instanceof Error ? reason.stack : undefined
  );
});

sendDebug(
  'info',
  `Worker booted | crossOriginIsolated=${String(self.crossOriginIsolated)} | SharedArrayBuffer=${typeof SharedArrayBuffer}`
);

type EngineLike = { handleMessage(msg: WorkerInboundMessage): Promise<void> };
let engine: EngineLike | null = null;
const pendingQueue: WorkerInboundMessage[] = [];

self.onmessage = (event: MessageEvent<WorkerInboundMessage>) => {
  sendDebug('info', `Worker received message: ${event.data.type}`);
  if (engine) {
    void engine.handleMessage(event.data);
  } else {
    pendingQueue.push(event.data);
  }
};

(async () => {
  try {
    sendDebug('info', 'Dynamically importing compiled proofWorker & o1js...');
    const mod = await import('../../../build/src/proofWorker.js');
    engine = new mod.ProofWorkerEngine({
      postMessage: (msg: WorkerOutboundMessage) => {
        self.postMessage(msg);
      },
    });
    sendDebug('info', 'ProofWorkerEngine initialized successfully.');
    while (pendingQueue.length > 0) {
      const next = pendingQueue.shift()!;
      await engine.handleMessage(next);
    }
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    sendDebug('error', `Failed to load o1js/worker module: ${error.message}`, error.stack);
    while (pendingQueue.length > 0) {
      const next = pendingQueue.shift()!;
      if ('requestId' in next) {
        self.postMessage({
          type: 'ERROR',
          requestId: next.requestId,
          stage: 'Initializing Worker',
          error: `${error.message}\n${error.stack ?? ''}`,
        } satisfies WorkerOutboundMessage);
      }
    }
  }
})();
