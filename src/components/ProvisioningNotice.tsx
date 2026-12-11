// Shown on every page while a search the app is waiting on waits for Cribl Search to provision compute.
import { Alert, Text } from '@capra/core';
import { PROVISIONING_TEXT } from '../../shared/api';
import { useProvisioning } from '../lib/provisioning';

export const PROVISIONING_EXPLAINED =
  'Cribl Search starts compute only when a search needs it, so the first search on a dataset after a quiet spell waits a minute or two while instances start. Later searches reuse them and start faster. The app waits for it (this time doesn\'t count against its timeouts) and runs a search once more if provisioning fails.';

export default function ProvisioningNotice() {
  const state = useProvisioning();
  if (!state) return null;
  return (
    <div className="preview-banner" role="status">
      <Alert appearance="info" layout="inline" title={`Cribl Search: ${PROVISIONING_TEXT[state]}`}>
        <Text variant="body-sm-normal">{PROVISIONING_EXPLAINED}</Text>
      </Alert>
    </div>
  );
}
