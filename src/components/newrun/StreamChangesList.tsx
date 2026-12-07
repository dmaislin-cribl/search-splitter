import { Prose } from '@capra/core';
import { describeStreamChanges, type StreamChangePlan } from '../../../shared/streamRouting';

/**
 * Start confirm: exactly what a routed run changes in Stream, one list per Worker Group target.
 * `placeholder` replaces the run id in ids when the run is split into parts (each part has its own).
 */
export default function StreamChangesList({ plans, runId, placeholder }: { plans: StreamChangePlan[]; runId: string; placeholder?: string }) {
  if (!plans.length) return null;
  const fix = (t: string) => (placeholder ? t.replaceAll(runId, placeholder) : t);
  return (
    <Prose>
      {plans.map((p) => (
        <section key={`${p.group}:${p.key}`}>
          <h4>{`Changes in Stream Worker Group ${p.group}${p.key === 'send' ? '' : ` (destination ${p.key})`}`}</h4>
          <ul>
            {describeStreamChanges(p).map((line) => (
              <li key={line}>{fix(line)}</li>
            ))}
          </ul>
        </section>
      ))}
    </Prose>
  );
}
