import { Button, Link, Text, Toast } from '@capra/core';
import { Copy } from '@capra/icons';
import { shortFiles } from '../../shared/streamRouting';
import { streamGroupUrl } from '../lib/criblLinks';

export type StreamStepsVariant = 'hold' | 'cleanup' | 'preview';

/** The commit message the steps suggest. */
export function stepsCommitMessage(variant: StreamStepsVariant, runName?: string): string {
  return variant === 'cleanup' ? `Search Splitter: remove the Route${runName ? ` for run ${runName}` : ''}` : `Search Splitter: add the Route${runName ? ` for run ${runName}` : ''}`;
}

/** Step texts, also used by tests and the agent. */
export function streamStepTexts(group: string, files: string[], variant: StreamStepsVariant, others?: string[]): string[] {
  const list = shortFiles(files, group) || 'the changed files';
  return [
    `Open Worker Group ${group} in Stream.`,
    `Commit ${list}${others?.length ? ` (the deploy also makes live ${shortFiles(others, group)}, committed earlier by someone else)` : ''}.`,
    `Deploy ${group}.`,
    variant === 'cleanup'
      ? 'The app checks every 30 seconds and marks the cleanup live by itself. Until then the group keeps running the old version.'
      : variant === 'hold'
        ? 'The app checks every 30 seconds and starts sending by itself.'
        : 'The run waits on hold until then, checks every 30 seconds and starts sending by itself.',
  ];
}

/**
 * The numbered steps the user takes in Stream (or Review, commit and deploy on the run page): open the group,
 * commit the files, deploy, then the app carries on by itself.
 */
export default function StreamSteps({ group, files, variant, runName, others }: { group: string; files: string[]; variant: StreamStepsVariant; runName?: string; others?: string[] }) {
  const steps = streamStepTexts(group, files, variant, others);
  const message = stepsCommitMessage(variant, runName);
  const copy = () => navigator.clipboard.writeText(message).then(() => Toast.success('Commit message copied.'), () => Toast.error('Could not copy.'));
  return (
    <ol className="stream-steps">
      <li>
        <Text variant="body-sm-normal">
          <Link href={streamGroupUrl(group)} isExternal>{`Open Worker Group ${group} in Stream`}</Link>
          {' (opens a new tab; Commit & Deploy is at the top of the page).'}
        </Text>
      </li>
      <li>
        <div className="row-tight">
          <Text variant="body-sm-normal">{steps[1]}</Text>
          <Button size="sm" variant="tertiary" leadingIcon={Copy} onClick={() => void copy()}>Copy commit message</Button>
        </div>
      </li>
      <li><Text variant="body-sm-normal">{steps[2]}</Text></li>
      <li><Text variant="body-sm-normal" color="subtle">{steps[3]}</Text></li>
    </ol>
  );
}
