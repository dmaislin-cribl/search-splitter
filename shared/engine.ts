// The run engine, as a step function. Each call to `stepRun` looks at a run's saved state, does the
// next bit of work (poll jobs, launch chunks, verify the cache, send, clean up) and returns the new
// state. Nothing is held in memory between steps, so:
//   - the backend can call it from a 1-minute cron tick with no browser open;
//   - the browser can call it in a loop as a fallback, and pick a run back up after a reload;
//   - a repeated or interrupted step is harmless (at-least-once delivery from the scheduler).

//
// The code lives in shared/engine/; this file is the public surface.

export { cacheAlertDue, queueAlert, sendTestAlert, shouldAlert, type QueueResult } from './engine/alerts.js';
export { ADAPT_SHARE, THROTTLE_RECOVER_MS, adaptChunks, isQueueFull, retrySafe } from './engine/chunks.js';
export { applyCommand } from './engine/commands.js';
export { CREATE_RETRY_MS, type EngineDeps, LAUNCH_GRACE_MS, VERIFY_DEADLINE_MS, VERIFY_INTERVAL_MS, clip, isChunkTerminal, isTransient, log, permissionHint, runtimeGrant } from './engine/core.js';
export { ENGINE_READY_TIMEOUT_MS } from './engine/exports.js';
export { type StepResult, stepRun } from './engine/step.js';
export { cleanupStreamRouting, routingPending, setupStreamRouting } from './engine/stream.js';
