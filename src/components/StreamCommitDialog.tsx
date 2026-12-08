import { Alert, Button, Checkbox, Modal, Text, TextField, Toast } from '@capra/core';
import { useEffect, useState } from 'react';
import { commitAndDeploy, reviewCommit, type CommitReview, type CommitStage } from '../../shared/streamCommit';
import { shortFiles } from '../../shared/streamRouting';
import type { Run, StreamSetup } from '../../shared/types';
import { api } from '../lib/clients';

interface Props {
  run: Run;
  setup: StreamSetup;
  stage: CommitStage;
  onClose: () => void;
}

/** One file's diff, + lines green and - lines red. */
function Diff({ lines }: { lines: string[] }) {
  return (
    <pre className="diff-view">
      {lines.map((l, i) => (
        <span key={i} className={l.startsWith('+') ? 'diff-add' : l.startsWith('-') ? 'diff-del' : l.startsWith('@@') ? 'diff-hunk' : 'diff-ctx'}>{l || ' '}</span>
      ))}
    </pre>
  );
}

/**
 * Review, then Commit and deploy: the exact files the app changed, their diff, what it added, what
 * it leaves alone and what a deploy would also make live. Commits only those files with a message
 * naming the run, then deploys that commit, after the user confirms. The engine notices the new
 * version on its next check, as when someone commits and deploys in Stream.
 */
export default function StreamCommitDialog({ run, setup: s, stage, onClose }: Props) {
  const [review, setReview] = useState<CommitReview>();
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState('');
  const [alsoUndeployed, setAlsoUndeployed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string>();

  useEffect(() => {
    let live = true;
    reviewCommit(api, run, s, stage)
      .then((r) => { if (live) { setReview(r); setMessage(r.message); } })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => { live = false; };
  }, [run, s, stage]);

  const go = async () => {
    if (!review) return;
    setBusy(true);
    setError(undefined);
    try {
      const { commit } = await commitAndDeploy(api, review, { message, alsoUndeployed });
      setDone(commit);
      Toast.success(`Committed ${commit.slice(0, 7)} and deployed ${s.group}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const canGo = !!review && !review.blocked && !done && (!review.undeployed.length || alsoUndeployed);
  const title = stage === 'setup' ? `Commit and deploy ${s.group} to start sending` : `Commit and deploy ${s.group} to finish the cleanup`;
  return (
    <Modal
      isOpen
      size="lg"
      title={title}
      onIsOpenChange={(v) => { if (!v) onClose(); }}
      footer={
        <Modal.FooterActions>
          <Button variant="secondary" onClick={onClose}>{done ? 'Close' : 'Cancel'}</Button>
          {!done && (
            <Button variant="primary" pending={busy} disabled={!canGo} onClick={() => void go()}>
              {`Commit ${review?.files.length ?? ''} ${review?.files.length === 1 ? 'file' : 'files'} and deploy`.replace('  ', ' ')}
            </Button>
          )}
        </Modal.FooterActions>
      }
    >
      <div className="stack-md">
        {!review && !error && <Text variant="body-sm-normal" color="subtle">{`Reading ${s.group}'s uncommitted changes…`}</Text>}
        {error && <Alert appearance="danger" layout="inline" title="Not committed">{error}</Alert>}
        {done && (
          <Alert appearance="success" layout="inline" title={`Committed ${done.slice(0, 7)} and deployed ${s.group}`}>
            {stage === 'setup'
              ? 'The run sees the new version on its next check (within about 30 seconds) and starts sending. Workers can take a minute to pick it up.'
              : 'The run marks the cleanup live on its next check.'}
          </Alert>
        )}
        {review && (
          <>
            <Text variant="body-sm-normal">
              {`The app commits only ${review.files.length === 1 ? 'this file' : 'these files'} in Worker Group ${s.group}, then deploys that commit to the group. Nothing else is committed.`}
            </Text>
            {review.blocked && <Alert appearance="warning" layout="inline" title="Commit this in Stream instead">{review.blocked}</Alert>}
            {review.files.map((f) => (
              <div key={f} className="stack-xs">
                <Text variant="body-sm-semibold">{shortFiles([f], s.group)}</Text>
                {review.diffs[f]?.length
                  ? <Diff lines={review.diffs[f]!} />
                  : <Text variant="body-sm-normal" color="subtle">Cribl didn't return a diff for this file; what the app wrote is below.</Text>}
              </div>
            ))}
            {review.added.length > 0 && (
              <details>
                <summary><Text variant="body-sm-semibold">{`What the app added (${review.added.length})`}</Text></summary>
                <div className="stack-sm">
                  {review.added.map((a) => (
                    <div key={a.what} className="stack-xs">
                      <Text variant="body-sm-normal">{a.what}</Text>
                      <pre className="diff-view">{JSON.stringify(a.conf, null, 2)}</pre>
                    </div>
                  ))}
                </div>
              </details>
            )}
            {review.leftAlone.length > 0 && (
              <Alert appearance="info" layout="inline" title="Left alone">
                {`Other uncommitted changes in ${s.group} are not part of this commit and stay uncommitted: ${shortFiles(review.leftAlone, s.group)}.`}
              </Alert>
            )}
            {review.undeployed.length > 0 && (
              <Alert appearance="warning" layout="inline" title="The deploy also makes other changes live">
                <div className="stack-sm">
                  <Text variant="body-sm-normal">{`${s.group} has changes someone else committed but nobody deployed: ${shortFiles(review.undeployed, s.group)}. A deploy makes the group run everything committed, so those go live too.`}</Text>
                  <Checkbox checked={alsoUndeployed} onChange={(e) => setAlsoUndeployed(e.target.checked)}>I understand: deploy those changes too</Checkbox>
                </div>
              </Alert>
            )}
            {!review.blocked && !done && <TextField label="Commit message" value={message} onChange={setMessage} />}
          </>
        )}
      </div>
    </Modal>
  );
}
