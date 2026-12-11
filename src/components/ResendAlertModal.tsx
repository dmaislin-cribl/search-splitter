import { Alert, Button, Modal, Text, Toast } from '@capra/core';
import { useState } from 'react';
import AlertTargetsPicker from './AlertTargetsPicker';
import { ALERT_DELAY_TEXT, validateNotify } from '../../shared/notify';
import type { NotifyTarget, Run } from '../../shared/types';
import { sendCommand } from '../lib/actions';

/**
 * Send alert on a finished run (Runs page and the run's … menu): sends the run's finish alert, with
 * its results as they are now, to the targets picked here. They start as the run's own targets and
 * can be changed: other targets, other email recipients, or a New target…. What is sent becomes the
 * run's alert targets. The engine sends it (the resendAlert command).
 */
export default function ResendAlertModal({ run, onClose, onSent }: { run: Run; onClose: () => void; onSent?: () => void }) {
  const [notify, setNotify] = useState<NotifyTarget[]>(() => run.config.alert?.notify ?? []);
  const [sending, setSending] = useState(false);
  const [tried, setTried] = useState(false);

  const problems = [...(notify.length ? [] : ['Pick at least one target.']), ...validateNotify(notify)];
  const before = run.config.alert?.notify ?? [];
  const changed = JSON.stringify(before.map((t) => [t.id, t.to ?? ''])) !== JSON.stringify(notify.map((t) => [t.id, t.to ?? '']));

  const send = async () => {
    setTried(true);
    if (problems.length) return;
    setSending(true);
    try {
      await sendCommand(run, 'resendAlert', { notify });
      Toast.success(`Alert queued. Cribl sends it ${ALERT_DELAY_TEXT}.`);
      onSent?.();
      onClose();
    } catch (e) {
      Toast.error(`Could not send the alert: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal
      isOpen
      size="lg"
      title={`Send the alert for "${run.config.name}"`}
      onIsOpenChange={(o) => !o && onClose()}
      onClose={onClose}
      footer={
        <Modal.FooterActions>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button variant="primary" pending={sending} onClick={() => void send()}>Send alert</Button>
        </Modal.FooterActions>
      }
    >
      <div className="stack-md">
        <Text variant="body-sm-normal" color="subtle">
          {`The app sends the run's finish alert, with its results as they are now (outcome, chunks, events and delivery), to the targets below. Cribl sends it ${ALERT_DELAY_TEXT}, and the run's Activity says when Cribl sent it. Change the targets or the email recipients, or create a new target; what you send to becomes this run's alert targets.`}
        </Text>
        {!before.length && <Alert appearance="info" layout="inline">This run had no alert targets. Pick one or more to send its alert now.</Alert>}
        <AlertTargetsPicker notify={notify} setNotify={setNotify} resend />
        {changed && before.length > 0 && !problems.length && (
          <Text variant="body-sm-normal" color="subtle">{`Changed from ${before.map((t) => (t.to ? `${t.id} (${t.to})` : t.id)).join(', ')}.`}</Text>
        )}
        {tried && problems.length > 0 && (
          <Alert appearance="danger" layout="inline" title="Can't send yet">
            <ul className="tight-list">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
          </Alert>
        )}
      </div>
    </Modal>
  );
}
