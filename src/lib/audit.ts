import { Toast } from '@capra/core';
import { undoCheck, undoGroup, usageGroupChange, type AuditEntry } from '../../shared/audit';
import { resultsLimitOf } from '../../shared/usageGroups';
import { api, store } from './clients';
import { currentUser } from './env';
import { confirmDanger } from './confirm';

/**
 * Undo a Usage Group change after confirming. Reads the group again first and refuses if its limit
 * changed since (someone else's change would be overwritten). Only the results limit is restored.
 */
export function undoUsageGroupChange(entry: AuditEntry, onDone: () => void): void {
  void (async () => {
    let current;
    try {
      current = (await api.listUsageGroups()).find((g) => g.id === entry.target);
    } catch (e) {
      Toast.error(`Could not read Usage Group "${entry.target}": ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const check = undoCheck(entry, current);
    if (!check.ok || !current) {
      Toast.error(`Can't undo: ${check.reason}`);
      return;
    }
    const target = undoGroup(entry, current);
    const back = resultsLimitOf(target);
    confirmDanger({
      title: `Undo the change to Usage Group "${entry.target}"?`,
      content: `Its Results limit goes back from ${resultsLimitOf(current)?.toLocaleString()} to ${back !== undefined ? back.toLocaleString() : 'not set (Cribl default)'}. This applies to every search by its members. Other settings and members of the group stay as they are now.`,
      confirmButtonText: 'Undo change',
      onConfirm: async () => {
        try {
          await api.updateUsageGroup(target);
          const by = await currentUser();
          const undo = usageGroupChange(current, target, by, Date.now(), entry.id);
          await store.saveAudit(undo);
          await store.saveAudit({ ...entry, undoneAt: undo.at, undoneBy: by, undoId: undo.id });
          Toast.success(`Usage Group "${entry.target}" is back to ${back !== undefined ? back.toLocaleString() : 'the Cribl default'}.`);
          onDone();
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          Toast.error(`Could not undo: ${/403|forbidden|permission/i.test(msg) ? 'changing Usage Groups needs the Search Admin permission.' : msg}`);
        }
      },
    });
  })();
}
