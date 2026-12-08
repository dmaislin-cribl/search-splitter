import { Alert, Button, Text } from '@capra/core';

export interface StillNeededIssue {
  /** Wizard step the problem is fixed on; none when it isn't yours to fix (the engine check). */
  step?: number;
  message: string;
}

interface Props {
  issues: StillNeededIssue[];
  steps: Array<{ title: string; flow: string }>;
  /** The step on screen (step-by-step layout); its problems come first. Undefined on All on one page. */
  current?: number;
  /** Opens a step (step-by-step layout). */
  onGo?: (step: number) => void;
  /** Start was pressed: problems are errors now, not reminders. */
  submitted?: boolean;
  /** Next was pressed while this step still had problems. */
  blocking?: boolean;
}

/**
 * What still blocks Start, grouped by the step it is fixed on, each with the step's number and name.
 * In step by step, the current step's problems come first; later steps' are reminders with a link.
 */
export default function StillNeeded({ issues, steps, current, onGo, submitted, blocking }: Props) {
  if (!issues.length) return null;
  const groups = new Map<number | undefined, string[]>();
  for (const i of issues) groups.set(i.step, [...(groups.get(i.step) ?? []), i.message]);
  const order = [...groups.keys()].sort((a, b) => (a === current ? -1 : b === current ? 1 : (a ?? -1) - (b ?? -1)));
  const here = current !== undefined && groups.has(current);
  const onlyLater = current !== undefined && !here && [...groups.keys()].every((k) => k === undefined || k > current);
  const title = blocking
    ? 'Finish this step before going on'
    : submitted
    ? 'Fix these before starting'
    : here
      ? 'Still needed on this step'
      : onlyLater
        ? 'Nothing more on this step. Later steps still need:'
        : 'Still needed before Start';
  return (
    <Alert appearance={submitted || blocking ? 'danger' : 'info'} layout="inline" title={title}>
      <div className="still-needed">
        {order.map((k) => {
          const s = k === undefined ? undefined : steps[k];
          const isHere = k === current;
          return (
            <div key={String(k)} className="still-needed-group">
              {s && (
                <div className="row-tight">
                  <span className={`flow-steps-n fs-${s.flow}`} aria-hidden="true">{k! + 1}</span>
                  <Text variant="body-sm-semibold">{isHere ? `${s.title} (this step)` : current === undefined ? s.title : `Step ${k! + 1}: ${s.title}`}</Text>
                  {onGo && !isHere && <Button size="sm" variant="tertiary" onClick={() => onGo(k!)}>{`Go to step ${k! + 1}`}</Button>}
                </div>
              )}
              <ul className="tight-list">{groups.get(k)!.map((m) => <li key={m}>{m}</li>)}</ul>
            </div>
          );
        })}
      </div>
    </Alert>
  );
}
