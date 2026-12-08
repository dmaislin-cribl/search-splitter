import { Alert, Link, Text } from '@capra/core';
import { useState } from 'react';
import { streamGroupUrl } from '../lib/criblLinks';
import { useRuns } from '../lib/hooks';
import { streamActions } from '../../shared/streamActions';

const runs = (list: Array<{ id: string; name: string }>) => list.map((r, i) => (
  <span key={r.id}>{i ? ', ' : ''}<Link href={`/runs/${encodeURIComponent(r.id)}`}>{r.name}</Link></span>
));

/**
 * App-wide: Stream needs the user to commit and deploy a Worker Group (a run on hold, or a cleanup
 * that isn't live). Hidden once nothing is pending; Dismiss hides it until the page reloads.
 */
export default function StreamActionBanner() {
  const { data } = useRuns(30_000);
  const [dismissed, setDismissed] = useState('');
  const actions = streamActions(data ?? []);
  const sig = JSON.stringify(actions);
  if (!actions.length || dismissed === sig) return null;
  return (
    <div className="banner-wrap">
      <Alert appearance="warning" title="Stream needs you: commit and deploy" action={{ label: 'Dismiss', onClick: () => setDismissed(sig) }}>
        <div className="stack-xs">
          {actions.map((a) => (
            <Text key={a.group} variant="body-sm-normal">
              <Link href={streamGroupUrl(a.group)} isExternal>{`Worker Group ${a.group}`}</Link>
              {a.hold.length > 0 && <>{': on hold until you commit and deploy, '}{runs(a.hold)}</>}
              {a.cleanup.length > 0 && <>{a.hold.length ? '; ' : ': '}{'cleanup not live yet, '}{runs(a.cleanup)}</>}
              {'. Review, commit and deploy on the run page, or follow the steps it lists in Stream.'}
            </Text>
          ))}
        </div>
      </Alert>
    </div>
  );
}
