// Easy mode's Chunks and timing: what the app chose and why, with nothing to set. Expert mode shows
// every control instead (NewRunPage timeA/timeB, runControls, limitsPanel).
import { Button, Pill, Text } from '@capra/core';
import type { ChunkExplanation } from '../../../shared/chunkExplain';
import { HelpHeading, WithHelp } from '../HelpTip';

interface Props {
  explanation: ChunkExplanation;
  /** Measuring the data right now. */
  measuring: boolean;
  /** One line on how the run goes: at a time, retries, restarts. */
  howItRuns: string;
  /** A copied run (Run again, a template, a schedule) keeps its own chunks: say so instead of recommending. */
  kept?: string;
  onExpert: () => void;
}

export default function EasyChunks({ explanation, measuring, howItRuns, kept, onExpert }: Props) {
  return (
    <div className="stack-md">
      <HelpHeading help="Easy mode measures your data and picks the chunk size, how many searches run at a time and the safeguards. Expert mode shows every setting.">Chunks, chosen for you</HelpHeading>
      <Text variant="body-md-semibold">{kept ?? (measuring ? 'Measuring your data to choose the chunks…' : explanation.headline)}</Text>
      <Text variant="body-sm-normal" color="subtle">{howItRuns}</Text>
      {!kept && !measuring && (
        <div className="stack-sm">
          <Text variant="body-sm-semibold">How the app chose this</Text>
          <ExplainSteps explanation={explanation} />
        </div>
      )}
      <div className="row-tight">
        <WithHelp label="Expert mode" help="Expert mode shows every chunk setting: Safer, Balanced or Faster, sizing by time or by events per search, parallel searches, retries, timeouts, stall restarts and the API limit. You can switch back to Easy at any time, here or in Settings.">
          <Button size="sm" variant="secondary" onClick={onExpert}>Change the chunks (Expert mode)</Button>
        </WithHelp>
      </div>
    </div>
  );
}

/** The numbered reasons behind the chunk size; the one that set it is marked. */
export function ExplainSteps({ explanation }: { explanation: ChunkExplanation }) {
  return (
    <ol className="explain-steps">
      {explanation.steps.map((s) => (
        <li key={s.title}>
          <div className="row-tight">
            <Text variant="body-sm-semibold">{s.title}</Text>
            {s.decided && <Pill variant="muted" appearance="info">Set the size</Pill>}
          </div>
          <Text variant="body-sm-normal">{s.text}</Text>
        </li>
      ))}
    </ol>
  );
}
