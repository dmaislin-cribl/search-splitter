import { Alert, Button, Card, Modal, Spinner, Text } from '@capra/core';
import { useCallback, useEffect, useState } from 'react';
import { ALERT_IDLE_MS, alertSearches, deleteAlertSearch, type AlertSearchInfo } from '../../shared/alertCleanup';
import { api, store } from '../lib/clients';
import { fmtStamp } from '../lib/format';
import { HelpHeading } from './HelpTip';

const IDLE_MIN = ALERT_IDLE_MS / 60_000;

/**
 * Cleanup > Alert searches: the app's alert saved searches (search_splitter_alert_<alert>, one per alert, run once).
 * The engine deletes each one 30 minutes after its alert; Delete removes one now. Per-target ones
 * left by 1.3.5–1.3.8 have no marker and go at the next cleanup.
 */
export default function AlertSearchesCard() {
  const [items, setItems] = useState<AlertSearchInfo[]>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();

  const load = useCallback(() => {
    setError(undefined);
    alertSearches(api, store.kv).then(setItems).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(load, [load]);

  const remove = (ids: string[]) =>
    Modal.confirm({
      title: ids.length === 1 ? 'Delete this alert search?' : `Delete ${ids.length} alert searches?`,
      content: `In Cribl Search, the app deletes the saved ${ids.length === 1 ? 'search' : 'searches'} ${ids.join(', ')} and ${ids.length === 1 ? 'its' : 'their'} notification. Nothing else changes. An alert queued in the last few minutes that hasn't been sent yet won't be sent.`,
      confirmButtonText: 'Delete',
      onConfirm: async () => {
        setBusy(ids.join(','));
        try {
          for (const id of ids) await deleteAlertSearch(api, store.kv, id);
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
        setBusy(undefined);
        load();
      },
    });

  return (
    <Card>
      <Card.Header>
        <HelpHeading help={`Cribl only sends notifications from scheduled saved searches, so each alert gets its own, search_splitter_alert_<alert>, which runs once at the next minute and notifies the alert's targets. The engine deletes each one ${IDLE_MIN} minutes after its alert (it checks every 10 minutes). Older per-target searches (search_splitter_alert_<target>, every 5 minutes) from earlier versions are deleted at the next check.`}>
          Alert searches
        </HelpHeading>
      </Card.Header>
      <Card.Content>
        <div className="stack-sm">
          {error && <Alert appearance="warning" layout="inline">{`Could not read or delete the alert searches: ${error}`}</Alert>}
          {!items && !error ? (
            <Spinner title="Reading the alert searches" />
          ) : items && !items.length ? (
            <Text variant="body-sm-normal" color="subtle">None. The app creates one for each alert and deletes it about 30 minutes later.</Text>
          ) : (
            <>
              {(items ?? []).map((s) => (
                <div key={s.id} className="row-between">
                  <div className="stack-xs">
                    <Text variant="body-sm-semibold">{s.id}</Text>
                    <Text variant="body-sm-normal" color="subtle">
                      {s.appCantDelete
                        ? "Made from your browser (Send test alert), so it belongs to you and the app's engine isn't allowed to delete it. It has already run; delete it here."
                        : s.lastAlertAt
                        ? `Last alert ${fmtStamp(s.lastAlertAt)}. Deleted by the app after ${fmtStamp(s.deleteAt!)} unless another alert comes.`
                        : 'No alert recorded by this version of the app: deleted at the next cleanup (within 10 minutes).'}
                    </Text>
                  </div>
                  <Button size="sm" variant="tertiary" pending={busy?.split(',').includes(s.id)} onClick={() => remove([s.id])}>Delete</Button>
                </div>
              ))}
              {(items ?? []).length > 1 && (
                <div className="row-tight">
                  <Button size="sm" variant="secondary" pending={!!busy} onClick={() => remove((items ?? []).map((s) => s.id))}>Delete all</Button>
                </div>
              )}
            </>
          )}
        </div>
      </Card.Content>
    </Card>
  );
}
