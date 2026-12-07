// Posts RunConfig.stageMessages System Messages, once per stage (shared/stageMessages.ts).
import { alertCovers, currentStage, stageMessage } from '../stageMessages.js';
import type { Run } from '../types.js';
import { type EngineDeps, errMessage, log } from './core.js';

export async function postStageMessage(run: Run, deps: EngineDeps): Promise<void> {
  if (!run.config.stageMessages) return;
  const stage = currentStage(run);
  if (!stage || run.stageMessages?.includes(stage)) return;
  run.stageMessages = [...(run.stageMessages ?? []), stage];
  if (alertCovers(run, stage)) return;
  const now = deps.now();
  try {
    await deps.api.postSystemMessage(stageMessage(run, stage, now));
  } catch (e) {
    // Say it once; later stages still try.
    if (!run.log.some((l) => l.message.startsWith('Could not post a System Message'))) log(run, now, 'warn', `Could not post a System Message for this stage: ${errMessage(e)}.`);
  }
}
