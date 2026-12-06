import { Alert, Button, Checkbox, IconButton, Pill, Text, TextField } from '@capra/core';
import { Plus, Trash } from '@capra/icons';
import { useState } from 'react';
import { DEFAULT_TAG_FIELD, MAX_TAGS, resolveTag, validateTags, type TagSuggestion } from '../../shared/tags';
import { HelpHeading } from './HelpTip';

interface Props {
  on: boolean;
  setOn: (v: boolean) => void;
  field: string;
  setField: (v: string) => void;
  templates: string[];
  setTemplates: (t: string[]) => void;
  suggestions: TagSuggestion[];
}

/** Tags written to every event of the run, as one array field. Suggested and recommended tags are one click. */
export default function EventTagsPanel({ on, setOn, field, setField, templates, setTemplates, suggestions }: Props) {
  const [custom, setCustom] = useState('');
  const now = Date.now();
  const preview = (t: string) => resolveTag(t, now, 'r…');
  const add = (t: string) => {
    const v = t.trim();
    if (!v || templates.includes(v) || templates.length >= MAX_TAGS) return;
    setTemplates([...templates, v]);
    setOn(true);
  };
  const err = on && templates.length ? validateTags({ field, templates, values: [] }) : undefined;
  const offered = suggestions.filter((s) => !templates.includes(s.tag));
  return (
    <div className="panel stack-md">
      <HelpHeading help={'Adds one field to every event the run sends or writes, holding a list of tags, for example ss_tags=["ss_26120514", "replay"]. Find a run\'s events later with | where tostring(ss_tags) contains "ss_26120514". Tokens such as {YYmmddHH} are filled in when each run starts (UTC).'}>
        Event tags
      </HelpHeading>
      <Checkbox checked={on} onChange={(e) => setOn(e.target.checked)}>Add tags to every event</Checkbox>
      {on && (
        <div className="stack-md">
          <div className="field-pair">
            <TextField label="Tags field" value={field} onChange={setField} placeholder={DEFAULT_TAG_FIELD}
              appearance={err && /field/.test(err) ? 'danger' : 'default'}
              helperText="The events get this field as an array. An existing field with this name is replaced." />
            <div className="row">
              <div className="grow">
                <TextField label="Custom tag" value={custom} onChange={setCustom} placeholder="e.g. siem_backfill or batch_{YYYYmmdd}"
                  onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); add(custom); setCustom(''); } }} />
              </div>
              <Button size="sm" leadingIcon={Plus} disabled={!custom.trim() || templates.length >= MAX_TAGS} onClick={() => { add(custom); setCustom(''); }}>Add tag</Button>
            </div>
          </div>
          {templates.length > 0 ? (
            <div className="stack-xs">
              <Text variant="body-sm-semibold">{`Tags on every event (${templates.length} of ${MAX_TAGS})`}</Text>
              {templates.map((t) => (
                <div className="row-tight" key={t}>
                  <Pill appearance="info">{t}</Pill>
                  {preview(t) !== t && <Text variant="body-sm-normal" color="subtle">{`→ ${preview(t)} if the run starts now`}</Text>}
                  <IconButton icon={Trash} size="sm" variant="tertiary" aria-label={`Remove tag ${t}`} onClick={() => setTemplates(templates.filter((x) => x !== t))} />
                </div>
              ))}
            </div>
          ) : (
            <Text variant="body-sm-normal" color="subtle">No tags yet. Add a suggested tag below or type your own.</Text>
          )}
          {err && <Alert appearance="danger" layout="inline">{err}</Alert>}
          {offered.length > 0 && (
            <div className="stack-xs">
              <Text variant="body-sm-semibold">Suggested and recommended</Text>
              {offered.map((s) => (
                <div className="row-tight" key={s.tag}>
                  <Button size="sm" variant="tertiary" leadingIcon={Plus} disabled={templates.length >= MAX_TAGS} onClick={() => add(s.tag)}>{s.tag}</Button>
                  <Pill variant="muted" appearance={s.kind === 'suggested' ? 'success' : 'default'}>{s.kind === 'suggested' ? 'Suggested' : 'Recommended'}</Pill>
                  <Text variant="body-sm-normal" color="subtle">{s.why}</Text>
                </div>
              ))}
            </div>
          )}
          <Text variant="body-sm-normal" color="subtle">
            Tokens: {'{YYmmddHH}'}, {'{YYYYmmddHH}'}, {'{YYYYmmdd}'} (UTC, when the run starts) and {'{run}'} (the run ID). Each scheduled run fills them in afresh.
          </Text>
        </div>
      )}
    </div>
  );
}
