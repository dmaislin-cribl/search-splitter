import { Alert, Button, Modal, NumberField, PasswordField, SelectField, Text, TextField, Toast, type Key } from '@capra/core';
import { useEffect, useState } from 'react';
import { describeTargetForm, TARGET_TYPE_INFO, targetBody, validateTargetForm, type TargetForm, type TargetType } from '../../shared/notifyTargets';
import { api } from '../lib/clients';

const EMPTY: TargetForm = { id: '', type: 'slack', method: 'POST', format: 'json_array', authType: 'none', severity: 'error', destinationType: 'topic', topicType: 'standard', awsAuthenticationMethod: 'auto', port: 587, encryptionOption: 'STARTTLS' };

const opts = <T extends string>(pairs: Array<[T, string]>) => pairs.map(([id, label]) => ({ id, label }));

/**
 * Creates a Cribl notification target (Slack, Webhook, PagerDuty, Amazon SNS, Email). Targets are
 * shared across the org, so Create first shows exactly what will be created, and the app never
 * edits or deletes them. Secrets are sent to Cribl only.
 */
export default function CreateTargetModal({ isOpen, onClose, onCreated, existingIds }: {
  isOpen: boolean;
  onClose: () => void;
  onCreated: (t: { id: string; type: TargetType }) => void;
  existingIds: string[];
}) {
  const [f, setF] = useState<TargetForm>(EMPTY);
  const [tried, setTried] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!isOpen) return;
    setF(EMPTY);
    setTried(false);
    setConfirming(false);
    setError(undefined);
  }, [isOpen]);

  const set = (patch: Partial<TargetForm>) => {
    setConfirming(false);
    setF((x) => ({ ...x, ...patch }));
  };
  const problems = validateTargetForm(f, existingIds);
  const text = (label: string, key: keyof TargetForm, placeholder?: string, helperText?: string) => (
    <TextField label={label} value={String(f[key] ?? '')} onChange={(v) => set({ [key]: v } as Partial<TargetForm>)} placeholder={placeholder} helperText={helperText} />
  );
  const secret = (label: string, key: keyof TargetForm) => (
    <PasswordField label={label} value={String(f[key] ?? '')} onChange={(v: string) => set({ [key]: v } as Partial<TargetForm>)} />
  );

  async function create() {
    setTried(true);
    if (problems.length) return;
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      await api.createNotificationTarget(targetBody(f));
      Toast.success(`Notification target ${f.id.trim()} created.`);
      onCreated({ id: f.id.trim(), type: f.type });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setConfirming(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      size="lg"
      title="New notification target"
      onIsOpenChange={(o) => !o && onClose()}
      onClose={onClose}
      footer={
        <Modal.FooterActions>
          <Button variant="secondary" onClick={confirming ? () => setConfirming(false) : onClose}>{confirming ? 'Back' : 'Cancel'}</Button>
          <Button variant="primary" pending={saving} onClick={() => void create()}>
            {confirming ? `Create ${f.id.trim()}` : 'Review…'}
          </Button>
        </Modal.FooterActions>
      }
    >
      <div className="stack-md">
        {confirming ? (
          <Alert appearance="warning" layout="inline" title="Create this notification target?">
            <ul className="tight-list">{describeTargetForm(f).map((l) => <li key={l}>{l}</li>)}</ul>
          </Alert>
        ) : (
          <>
            <div className="field-pair">
              <SelectField
                label="Type"
                required
                items={(Object.keys(TARGET_TYPE_INFO) as TargetType[]).map((k) => ({ id: k, label: TARGET_TYPE_INFO[k].label, description: TARGET_TYPE_INFO[k].what }))}
                value={f.type}
                onChange={(k: Key | null) => k && set({ type: String(k) as TargetType })}
              />
              {text('Target ID', 'id', 'ops_slack', 'Letters, numbers, "_" and "-". It cannot be changed later.')}
            </div>

            {f.type === 'slack' && text('Incoming Webhook URL', 'url', 'https://hooks.slack.com/services/…', 'From the Slack app\'s Incoming Webhooks page. Treat it as a secret.')}

            {f.type === 'webhook' && (
              <>
                {text('URL', 'url', 'https://example.com/hooks/cribl')}
                <div className="field-pair">
                  <SelectField label="Method" items={opts([['POST', 'POST'], ['PUT', 'PUT'], ['PATCH', 'PATCH']])} value={f.method} onChange={(k: Key | null) => k && set({ method: String(k) as TargetForm['method'] })} />
                  <SelectField label="Format" items={opts([['json_array', 'JSON array'], ['ndjson', 'NDJSON (one JSON per line)']])} value={f.format} onChange={(k: Key | null) => k && set({ format: String(k) as TargetForm['format'] })} />
                </div>
                <SelectField label="Authentication" items={opts([['none', 'None'], ['basic', 'Basic (username and password)'], ['token', 'Bearer token']])} value={f.authType} onChange={(k: Key | null) => k && set({ authType: String(k) as TargetForm['authType'] })} />
                {f.authType === 'basic' && <div className="field-pair">{text('Username', 'username')}{secret('Password', 'password')}</div>}
                {f.authType === 'token' && secret('Token', 'token')}
              </>
            )}

            {f.type === 'pager_duty' && (
              <div className="field-pair">
                {secret('Routing key', 'routingKey')}
                <SelectField label="Severity" items={opts([['info', 'Info'], ['warning', 'Warning'], ['error', 'Error'], ['critical', 'Critical']])} value={f.severity} onChange={(k: Key | null) => k && set({ severity: String(k) as TargetForm['severity'] })} />
              </div>
            )}

            {f.type === 'sns' && (
              <>
                <div className="field-pair">
                  {text('AWS region', 'region', 'us-east-1')}
                  <SelectField label="Send to" items={opts([['topic', 'An SNS topic'], ['phoneNumber', 'A phone number (SMS)']])} value={f.destinationType} onChange={(k: Key | null) => k && set({ destinationType: String(k) as TargetForm['destinationType'] })} />
                </div>
                {f.destinationType === 'phoneNumber' ? text('Phone number', 'phoneNumber', '+14155550100') : (
                  <>
                    <div className="field-pair">
                      {text('Topic ARN', 'topicArn', 'arn:aws:sns:us-east-1:123456789012:alerts')}
                      <SelectField label="Topic type" items={opts([['standard', 'Standard'], ['fifo', 'FIFO']])} value={f.topicType} onChange={(k: Key | null) => k && set({ topicType: String(k) as TargetForm['topicType'] })} />
                    </div>
                    {f.topicType === 'fifo' && text('Message group ID', 'messageGroupId', 'search-splitter')}
                  </>
                )}
                <SelectField label="AWS credentials" items={opts([['auto', 'Automatic (Cribl\'s role or environment)'], ['manual', 'Access key and secret key']])} value={f.awsAuthenticationMethod} onChange={(k: Key | null) => k && set({ awsAuthenticationMethod: String(k) as TargetForm['awsAuthenticationMethod'] })} />
                {f.awsAuthenticationMethod === 'manual' && <div className="field-pair">{text('Access key ID', 'awsApiKey')}{secret('Secret access key', 'awsSecretKey')}</div>}
              </>
            )}

            {f.type === 'smtp' && (
              <>
                <div className="field-pair">
                  {text('SMTP host', 'host', 'smtp.example.com')}
                  <NumberField label="Port" min={1} max={65535} value={f.port ?? 587} onChange={(n) => set({ port: Number.isFinite(n) ? Math.round(n) : 587 })} />
                </div>
                <div className="field-pair">
                  {text('From address', 'from', 'cribl-alerts@example.com')}
                  <SelectField label="Encryption" items={opts([['STARTTLS', 'STARTTLS'], ['STARTTLS_REQUIRED', 'Require STARTTLS'], ['TLS', 'TLS (SMTPS)'], ['NONE', 'None']])} value={f.encryptionOption} onChange={(k: Key | null) => k && set({ encryptionOption: String(k) as TargetForm['encryptionOption'] })} />
                </div>
                <div className="field-pair">{text('Username (optional)', 'smtpUsername')}{secret('Password', 'smtpPassword')}</div>
                <Text variant="body-sm-normal" color="subtle">Recipients are chosen for each run under Alerts.</Text>
              </>
            )}

            {tried && problems.length > 0 && (
              <Alert appearance="danger" layout="inline" title="Fix these first">
                <ul className="tight-list">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
              </Alert>
            )}
            <Text variant="body-sm-normal" color="subtle">Secrets go straight to Cribl and are never saved in the app. Creating targets usually needs an admin role in Cribl.</Text>
          </>
        )}
        {error && <Alert appearance="danger" layout="inline" title="Cribl did not create the target">{error}</Alert>}
      </div>
    </Modal>
  );
}
