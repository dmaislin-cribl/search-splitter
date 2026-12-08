import { Alert, Button, NumberField, Text, Toast } from '@capra/core';
import { useState } from 'react';
import {
  RESULTS_MAX,
  SYSTEM_GROUP,
  checkChunksAgainstLimit,
  effectiveResultsLimit,
  groupFor,
  withResultsLimit,
  type UsageGroup,
} from '../../shared/usageGroups';
import { api, store } from '../lib/clients';
import { currentUser } from '../lib/env';
import { undoUsageGroupChange } from '../lib/audit';
import { usageGroupChange, type AuditEntry } from '../../shared/audit';
import { fmtNum } from '../lib/format';
import HelpTip from './HelpTip';
import { confirmDanger } from '../lib/confirm';

const APP_ID = window.CRIBL_APP_ID ?? 'search-splitter';

interface Props {
  groups?: UsageGroup[];
  error?: string;
  onGroups: (g: UsageGroup[]) => void;
  /** Average events per chunk at the selected size, and how much busier the busiest period is. */
  perChunk?: number;
  peak?: number;
  /** The delivery can be cut off at the limit (Search only, Direct to Stream, tee'd Lakehouse export). */
  applies: boolean;
  maxResults?: number;
  setMaxResults: (n: number | undefined) => void;
}

/**
 * The Results limit each chunk's search runs under (the app's Usage Group, capped by the system
 * group), checked against the busiest chunk, with ways to raise it: for this run only, on the
 * Usage Group, or on the system group. Changing a group is confirmed first and names the group.
 */
export default function ResultsLimitPanel({ groups, error, onGroups, perChunk, peak, applies, maxResults, setMaxResults }: Props) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<AuditEntry>();
  const group = groups ? groupFor(groups, [APP_ID]) : undefined;
  const lim = groups ? effectiveResultsLimit(groups, group) : undefined;
  const system = groups?.find((g) => g.id === SYSTEM_GROUP);
  const limit = maxResults ?? lim?.effective;
  const check = perChunk !== undefined && limit ? checkChunksAgainstLimit(perChunk, peak ?? 1, limit) : undefined;
  const [target, setTarget] = useState<number>();
  const want = target ?? check?.suggested ?? Math.min(RESULTS_MAX, (limit ?? 50_000) * 2);

  async function reload() {
    try {
      onGroups(await api.listUsageGroups());
    } catch {
      /* keep the old view */
    }
  }

  function raise(g: UsageGroup, n: number) {
    const isSystem = g.id === SYSTEM_GROUP;
    const members = g.usersCount ?? (g.users ? Object.keys(g.users).length : undefined);
    const old = g.rules.maxResultsPerSearch?.limit;
    confirmDanger({
      title: `Change the Results limit of Usage Group "${g.id}"?`,
      content: `${isSystem ? 'The system group caps every search in this Cribl Search workspace, by every user, Pack and dashboard.' : `This applies to every search by ${members !== undefined ? `the ${fmtNum(members)} ${members === 1 ? 'member' : 'members'} of` : 'every member of'} "${g.id}", not only this run.`} The Results limit goes from ${old !== undefined ? fmtNum(Number(old)) : 'not set (Cribl default)'} to ${fmtNum(n)}. Larger limits keep more events per search job, which uses more Search storage and makes result pages slower. Everything else in the group stays as it is. You can change it back in Cribl Search > Settings > Usage Groups.`,
      confirmButtonText: `Set ${g.id} to ${fmtNum(n)}`,
      onConfirm: async () => {
        setBusy(true);
        try {
          const after = withResultsLimit(g, n);
          await api.updateUsageGroup(after);
          const entry = usageGroupChange(g, after, await currentUser(), Date.now());
          await store.saveAudit(entry).catch(() => undefined);
          setLast(entry);
          Toast.success(`Usage Group "${g.id}" now allows ${fmtNum(n)} results per search. Undo it here or in Settings > Change log.`);
          await reload();
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          Toast.error(`Could not change "${g.id}": ${/403|forbidden|permission/i.test(msg) ? 'changing Usage Groups needs the Search Admin permission.' : msg}`);
        } finally {
          setBusy(false);
        }
      },
    });
  }

  const source = lim
    ? lim.setBy === 'system'
      ? `set by the system group${lim.groupLimit !== undefined ? `, which caps "${group?.id}" (${fmtNum(lim.groupLimit)})` : ''}`
      : lim.setBy === 'group'
        ? `Usage Group "${group?.id}"${lim.systemLimit !== undefined ? `; the system group allows up to ${fmtNum(lim.systemLimit)}` : ''}`
        : `Cribl's default; "${group?.id ?? 'default'}" sets no limit`
    : undefined;

  const overGroup = !!lim && want > lim.effective && (lim.groupLimit === undefined || want > lim.groupLimit) && group && group.id !== SYSTEM_GROUP;
  const overSystem = !!lim && lim.systemLimit !== undefined && want > lim.systemLimit;

  return (
    <div className="stack-sm">
      <div className="row-tight">
        <Text variant="body-sm-semibold">Results limit</Text>
        <HelpTip
          label="Results limit"
          text="Each chunk is one Cribl Search search, and a search keeps at most its Usage Group's Results limit of events (50,000 by default, up to 10,000,000). Runs execute as the app, so the app's Usage Group applies, capped by the system group. Exports to Lake write every event regardless."
        />
      </div>
      {last && !last.undoneAt && (
        <Alert appearance="info" layout="inline" title={last.summary} action={{ label: 'Undo', onClick: () => undoUsageGroupChange(last, () => { setLast({ ...last, undoneAt: Date.now() }); void reload(); }) }}>
          Recorded in Settings &gt; Change log, where it can also be undone later.
        </Alert>
      )}
      {error ? (
        <Text variant="body-sm-normal" color="subtle">{`Could not read the Usage Groups (${error}). Chunks are checked against the row limit under Limits instead.`}</Text>
      ) : !lim ? (
        <Text variant="body-sm-normal" color="subtle">Reading the Usage Groups…</Text>
      ) : (
        <Text variant="body-sm-normal">
          {maxResults !== undefined
            ? `This run sets its own limit: ${fmtNum(maxResults)} results per chunk (set max_results_per_search). The usage group allows ${fmtNum(lim.effective)} (${source}).`
            : `Each chunk's search can keep up to ${fmtNum(lim.effective)} events (${source}).`}
          {!applies ? ' This delivery writes every event, so the limit does not cut chunks off.' : ''}
        </Text>
      )}
      {applies && check && (check.over || check.near) && (
        <Alert appearance={check.over ? 'danger' : 'warning'} layout="inline" title={check.over ? 'Chunks will be cut off at the results limit' : 'Chunks come close to the results limit'}>
          {`The busiest chunk should hold about ${fmtNum(check.busiest)} events, ${check.over ? 'more than' : `${Math.round((check.busiest / check.limit) * 100)}% of`} the ${fmtNum(check.limit)} limit. ${
            check.beyondMax
              ? `That is more than even the 10,000,000 maximum, so use smaller chunks.`
              : 'Use smaller chunks, or raise the limit below.'
          }`}
        </Alert>
      )}
      {lim && applies && (check?.near || open) && !check?.beyondMax ? (
        <div className="stack-sm">
          <div className="row">
            <NumberField
              label="New results limit"
              min={1}
              max={RESULTS_MAX}
              value={want}
              onChange={(v) => setTarget(Number.isFinite(v) ? Math.min(RESULTS_MAX, Math.max(1, Math.round(v))) : undefined)}
              helperText={check ? `Suggested ${fmtNum(check.suggested)}: twice the busiest chunk. Up to 10,000,000.` : 'Up to 10,000,000.'}
            />
          </div>
          <div className="row">
            <Button size="sm" variant="secondary" onClick={() => setMaxResults(want)}>Use for this run only</Button>
            {group && group.id !== SYSTEM_GROUP && (
              <Button size="sm" variant="secondary" disabled={busy || !overGroup} onClick={() => raise(group, want)}>{`Raise Usage Group "${group.id}"`}</Button>
            )}
            {system && (
              <Button size="sm" variant="secondary" disabled={busy || !overSystem} onClick={() => raise(system, want)}>Raise the system limit</Button>
            )}
            {maxResults !== undefined && <Button size="sm" variant="tertiary" onClick={() => setMaxResults(undefined)}>Use the group&apos;s limit</Button>}
          </div>
          <Text variant="body-sm-normal" color="subtle">
            {`For this run only adds set max_results_per_search=${fmtNum(want).replace(/,/g, '')}; to every chunk. Cribl lets only Search Admins raise a limit this way, so it works when the app's identity has that permission${overSystem ? `, and the system group (${fmtNum(lim.systemLimit!)}) still caps it` : ''}. Raising a Usage Group changes it for every member and needs Search Admin.${overSystem ? ' This limit is above the system cap, so raise the system limit as well.' : ''}`}
          </Text>
        </div>
      ) : lim && applies ? (
        <div>
          <Button size="sm" variant="tertiary" onClick={() => setOpen(true)}>Adjust the results limit…</Button>
        </div>
      ) : null}
    </div>
  );
}
