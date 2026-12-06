import { Alert, Button, Text } from '@capra/core';
import type { Advice, AdviceAction } from '../../../shared/advice';

interface Props {
  advice: Advice[];
  /** Ids the user chose to keep their own approach for. */
  kept: Set<string>;
  onApply: (a: Advice) => void;
  onKeep: (id: Advice['id']) => void;
  onReconsider: (id: Advice['id']) => void;
}

/**
 * Recommended approach. Each card says what to change, why it is better, what improves and what the
 * user gives up. Nothing changes until they choose the action; "Keep my choice" folds the card into a
 * one-line note that still says why (and the Start summary repeats it).
 */
export default function ApproachAdvice({ advice, kept, onApply, onKeep, onReconsider }: Props) {
  if (!advice.length) return null;
  return (
    <div className="stack-sm">
      {advice.map((a) =>
        kept.has(a.id) ? (
          <div key={a.id} className="row-between">
            <Text variant="body-sm-normal" color="subtle">{`You kept your approach. Recommended: ${a.title}.`}</Text>
            <Button size="sm" variant="tertiary" onClick={() => onReconsider(a.id)}>Show why</Button>
          </div>
        ) : (
          <Alert key={a.id} appearance="info" title={`Recommended: ${a.title}`}>
            <div className="stack-sm">
              <Text>{a.why}</Text>
              {(a.gains.length > 0 || a.costs.length > 0) && (
                <div className="field-pair">
                  {a.gains.length > 0 && (
                    <div className="stack-xs">
                      <Text variant="body-sm-semibold">Better</Text>
                      <ul className="tight-list">{a.gains.map((g) => <li key={g}><Text variant="body-sm-normal">{g}</Text></li>)}</ul>
                    </div>
                  )}
                  {a.costs.length > 0 && (
                    <div className="stack-xs">
                      <Text variant="body-sm-semibold">Before you switch</Text>
                      <ul className="tight-list">{a.costs.map((c) => <li key={c}><Text variant="body-sm-normal">{c}</Text></li>)}</ul>
                    </div>
                  )}
                </div>
              )}
              <div className="row">
                {a.action && <Button size="sm" variant="primary" onClick={() => onApply(a)}>{a.action.label}</Button>}
                <Button size="sm" variant="secondary" onClick={() => onKeep(a.id)}>{a.action ? 'Keep my choice' : 'Got it'}</Button>
              </div>
            </div>
          </Alert>
        ),
      )}
    </div>
  );
}

export type { AdviceAction };
