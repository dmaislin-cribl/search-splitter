import { Alert } from '@capra/core';
import { useAppState } from '../lib/hooks';

/** Runs execute on Cribl only, so say plainly when the server-side engine can't take new runs. */
export default function EngineBanner() {
  const { backend, recheckBackend } = useAppState();
  if (!backend || backend.available) return null;
  return (
    <Alert
      appearance="warning"
      title="The server-side engine is not available"
      action={{ label: 'Check again', onClick: recheckBackend }}
    >
      {`${backend.reason} Runs execute on Cribl, so new runs can't start until it is. It needs Cribl 4.20 or later with backend functions enabled, and the app's schedule running.`}
    </Alert>
  );
}
