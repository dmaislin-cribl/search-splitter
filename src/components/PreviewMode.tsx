// Preview mode's switch (menu) and banner (every page). See src/lib/preview.ts.
import { Alert, Button, Text, VerticalNavigation } from '@capra/core';
import { EyeOutlined } from '@capra/icons';
import { useEffect } from 'react';
import { PREVIEW_TEXT } from '../../shared/preview';
import { confirmWarning } from '../lib/confirm';
import { previewOn, resetPreview, setPreview } from '../lib/preview';

/** Explain preview mode and start it when the user agrees. */
export function askStartPreview(): void {
  confirmWarning({
    title: 'Try the app in preview mode',
    confirmButtonText: 'Start preview',
    content: (
      <div className="stack-sm">
        <Text variant="body-sm-normal">Preview mode shows the whole experience with made-up data. Nothing runs in Cribl or Splunk, and nothing is saved in your workspace.</Text>
        <ul>
          <li><Text variant="body-sm-normal">Every connection is already set up: Splunk Cloud (with DDAA restores), the other tools, Lake, Lakehouse and Stream.</Text></li>
          <li><Text variant="body-sm-normal">Test query, Recommended chunks, index lists and restore steps answer with made-up results.</Text></li>
          <li><Text variant="body-sm-normal">Runs finish in a minute or two; a DDAA restore is ready in seconds; alerts are shown but never sent.</Text></li>
          <li><Text variant="body-sm-normal">Preview runs stay in this browser tab until you leave preview or close it.</Text></li>
        </ul>
      </div>
    ),
    onConfirm: () => setPreview(true),
  });
}

export function PreviewNavItem() {
  const on = previewOn();
  return (
    <VerticalNavigation.Item
      label={on ? 'Leave preview' : 'Preview mode'}
      icon={<EyeOutlined />}
      onClick={() => (on ? setPreview(false) : askStartPreview())}
    />
  );
}

export function PreviewBanner() {
  const on = previewOn();
  // A coloured frame around the whole app while preview is on (App.css .preview-on), so no page looks real.
  useEffect(() => {
    document.body.classList.toggle('preview-on', on);
    return () => document.body.classList.remove('preview-on');
  }, [on]);
  if (!on) return null;
  return (
    <div className="preview-banner preview-banner-sticky" role="status" aria-live="polite">
      <Alert appearance="warning" layout="inline" title="PREVIEW MODE: made-up data, nothing is real">
        <div className="row-between">
          <Text variant="body-sm-normal">{`${PREVIEW_TEXT} Runs, connections and results on every page are pretend; your real runs and settings are untouched.`}</Text>
          <div className="row-tight">
            <Button size="sm" variant="secondary" onClick={() => resetPreview()}>Start over</Button>
            <Button size="sm" variant="primary" onClick={() => setPreview(false)}>Leave preview</Button>
          </div>
        </div>
      </Alert>
    </div>
  );
}
