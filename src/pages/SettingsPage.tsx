import { Alert, Breadcrumb, Breadcrumbs, Button, NumberField, PageHeader, RadioGroup, RadioTile, SelectField, Text, TextField, Toast, type Key } from '@capra/core';
import { useEffect, useState } from 'react';
import { DEFAULT_SETTINGS, type Settings } from '../../shared/types';
import { useAppState } from '../lib/hooks';
import HelpTip, { HelpHeading } from '../components/HelpTip';
import ChangeLog from '../components/ChangeLog';
import { useMode, type Mode } from '../lib/mode';

export default function SettingsPage() {
  const { settings, saveSettings, settingsError, backend, recheckBackend } = useAppState();
  const [mode, setMode] = useMode();
  const [s, setS] = useState<Settings>(settings);
  const [saving, setSaving] = useState(false);
  useEffect(() => setS(settings), [settings]);

  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setS((p) => ({ ...p, [k]: v }));
  const num = (k: keyof Settings, min: number, max: number) => (v: number) => set(k, (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : DEFAULT_SETTINGS[k]) as never);

  const exportErr = s.exportClause.includes('{dataset}') ? undefined : 'Must contain {dataset}.';
  const dirty = JSON.stringify(s) !== JSON.stringify(settings);

  async function save() {
    if (exportErr) return;
    setSaving(true);
    try {
      await saveSettings({ ...s, defaultConcurrency: Math.min(s.defaultConcurrency, s.maxConcurrency) });
      Toast.success('Settings saved.');
    } catch (e) {
      Toast.error(`Could not save settings: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <PageHeader breadcrumbs={<Breadcrumbs><Breadcrumb>Settings</Breadcrumb></Breadcrumbs>} actions={<HelpTip placement="bottom" label="Settings" text="Defaults for new runs, shared by everyone using the app. Runs already started keep their own settings." />} />
      <div className="content">
        {settingsError && <div className="span-12"><Alert appearance="warning" title="Using default settings">{`Saved settings could not be read: ${settingsError}`}</Alert></div>}

        <div className="span-12 panel stack-md">
          <HelpHeading help="Your own choice, saved for you only (not for everyone using the app). New run has the same switch at the top.">Easy or Expert mode</HelpHeading>
          <RadioGroup name="mode" aria-label="Mode" layout="horizontal" FORCE__className="tile-grid" value={mode} onChange={(e) => setMode(e.target.value as Mode)}>
            <RadioTile value="easy" description="New run measures your data and picks the chunk size, parallel searches and safeguards, then shows what it chose and why. Chunk, retry and limit settings stay hidden." FORCE__className="tile-even">Easy (recommended)</RadioTile>
            <RadioTile value="expert" description="New run shows every chunk setting: Safer, Balanced or Faster, sizing by time or by events per search, parallel searches, when to start, retries, timeouts and limits." FORCE__className="tile-even">Expert</RadioTile>
          </RadioGroup>
        </div>

        <div className="span-6 panel stack-md">
          <HelpHeading help="Runs execute on Cribl with a backend function every minute. Shows whether it is available.">Engine</HelpHeading>
          <Text variant="body-sm-normal" color="subtle">
            Runs execute on Cribl (server-side) with the app&apos;s approved permissions, and keep going when the app is closed.
          </Text>
          <div className="row-between">
            <Text variant="body-sm-normal" color="subtle">
              {backend === undefined ? 'Checking the server-side engine…' : backend.available ? 'Server-side engine: available.' : `Server-side engine: not available. ${backend.reason}`}
            </Text>
            <Button size="sm" variant="tertiary" onClick={recheckBackend}>Check again</Button>
          </div>
          <div className="field-pair">
            <NumberField label="Server status check interval (s)" min={5} max={50} value={s.backendPollSeconds} onChange={num('backendPollSeconds', 5, 50)}
              helperText="Within each one-minute tick. Lower is faster but uses more of the app's API budget." />
            <NumberField label="Browser status check interval (s)" min={1} max={60} value={s.pollIntervalSeconds} onChange={num('pollIntervalSeconds', 1, 60)} />
          </div>
        </div>

        <div className="span-6 panel stack-md">
          <HelpHeading help="Starting values for New run: parallel searches at a time, retries, time limits, the row limit, the time zone and the Worker Group.">Run defaults</HelpHeading>
          <div className="field-pair">
            <NumberField label="Parallel searches at a time (default)" min={1} max={s.maxConcurrency} value={s.defaultConcurrency} onChange={num('defaultConcurrency', 1, 20)} />
            <NumberField label="Parallel searches at a time (maximum)" min={1} max={20} value={s.maxConcurrency} onChange={num('maxConcurrency', 1, 20)} />
            <NumberField label="Automatic retries per chunk" min={0} max={10} value={s.retries} onChange={num('retries', 0, 10)} />
            <NumberField label="Cancel a chunk after (minutes)" min={1} max={1440} value={s.jobTimeoutMinutes} onChange={num('jobTimeoutMinutes', 1, 1440)} />
            <NumberField label="Row limit to watch for" min={0} value={s.defaultRowLimit} onChange={num('defaultRowLimit', 0, 10_000_000)}
              helperText="New runs use the Usage Group's results limit when Cribl reports one." />
            <NumberField label="Maximum chunks per run" min={1} max={5000} value={s.maxChunks} onChange={num('maxChunks', 1, 5000)} />
          </div>
          <div className="field-pair">
            <SelectField label="Time zone" items={[{ id: 'local', label: 'Local' }, { id: 'utc', label: 'UTC' }]} value={s.defaultTimeZone}
              onChange={(k: Key | null) => k && set('defaultTimeZone', k as Settings['defaultTimeZone'])} />
            <TextField label="Default Worker Group" value={s.sendGroup} onChange={(v) => set('sendGroup', v.trim() || 'default')} />
          </div>
        </div>

        <div className="span-6 panel stack-md">
          <HelpHeading help="Where Lake cache runs stage their events, how long Lake keeps a cache as a safety net, and the operator that writes it.">Lake cache</HelpHeading>
          <div className="field-pair">
            <TextField label="Lake ID" value={s.lakeId} onChange={(v) => set('lakeId', v.trim() || 'default')} />
            <NumberField label="Dataset retention (days)" min={1} max={365} value={s.cacheRetentionDays} onChange={num('cacheRetentionDays', 1, 365)}
              helperText="A safety net if a dataset is never deleted." />
          </div>
          <TextField label="Operator that saves results" value={s.exportClause} onChange={(v) => set('exportClause', v)}
            appearance={exportErr ? 'danger' : 'default'} helperText={exportErr ?? '{dataset} is replaced with the cache dataset name.'} />
        </div>

        <div className="span-6 panel stack-md">
          <HelpHeading help="Big runs ask whoever starts them to approve by typing the run name. The run records who approved it and why. Estimates come from New run's count or samples; set a value to 0 to turn that check off.">Approval for big runs</HelpHeading>
          <div className="field-pair">
            <NumberField label="Data read more than (TB)" min={0} max={100_000} step={0.1} value={s.approvalBytes / 1e12}
              onChange={(v) => set('approvalBytes', Number.isFinite(v) ? Math.max(0, v) * 1e12 : DEFAULT_SETTINGS.approvalBytes)} />
            <NumberField label="Total search time more than (hours)" min={0} max={100_000} value={s.approvalSearchHours} onChange={num('approvalSearchHours', 0, 100_000)} />
          </div>
        </div>

        <div className="span-12 row-end">
          <Button variant="secondary" disabled={!dirty} onClick={() => setS(settings)}>Cancel</Button>
          <Button variant="primary" disabled={!dirty || !!exportErr} pending={saving} onClick={save}>Save</Button>
        </div>
        <ChangeLog />
      </div>
    </>
  );
}
