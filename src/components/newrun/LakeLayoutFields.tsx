import { Radio, RadioGroup, SelectField, Text, TextField, type Key } from '@capra/core';
import { MAX_LAKE_PARTITIONS } from '../../../shared/partitions';
import type { LakeFormat } from '../../../shared/types';

interface Props {
  format: LakeFormat | undefined;
  setFormat: (f: LakeFormat) => void;
  partitions: string[];
  setPartitions: (p: string[]) => void;
  /** Fields the source is partitioned by, in path order: offered as Lake Partitions. */
  pathFields: string[];
  name?: string;
}

/** Format and Lake Partitions of a new Lake dataset. Time partitions (to the hour) are automatic. */
export default function LakeLayoutFields({ format, setFormat, partitions, setPartitions, pathFields, name = 'lake-format' }: Props) {
  const items = [...new Set([...pathFields, ...partitions])].map((f) => ({ id: f, label: f, description: pathFields.includes(f) ? 'In the source path' : undefined }));
  return (
    <div className="stack-sm">
      <Text variant="body-sm-semibold">Format</Text>
      <RadioGroup name={name} aria-label="Format" layout="horizontal" value={format ?? 'json'} onChange={(e) => setFormat(e.target.value as LakeFormat)}>
        <Radio value="parquet">Parquet (faster searches)</Radio>
        <Radio value="json">JSON (Cribl's default)</Radio>
      </RadioGroup>
      {items.length ? (
        <SelectField
          label="Lake Partitions"
          selectionMode="multiple"
          showSelectAllButton={false}
          items={items}
          value={partitions}
          onChange={(keys: Set<Key>) => {
            // Keep the order fields were picked in (broad first), at most three.
            const picked = [...keys].map(String);
            const kept = partitions.filter((p) => picked.includes(p));
            setPartitions([...kept, ...picked.filter((p) => !kept.includes(p))].slice(0, MAX_LAKE_PARTITIONS));
          }}
          placeholder="None"
          helperText={`Up to ${MAX_LAKE_PARTITIONS} fields with few values each (10 or fewer), broad first. Searches that filter on them read fewer files. Time partitions to the hour are automatic.`}
        />
      ) : (
        <TextField
          label="Lake Partitions"
          value={partitions.join(', ')}
          onChange={(v: string) => setPartitions(v.split(',').map((s) => s.trim()).filter(Boolean).slice(0, MAX_LAKE_PARTITIONS))}
          placeholder="e.g. region, sourcetype"
          helperText={`Optional: up to ${MAX_LAKE_PARTITIONS} fields with few values each, comma-separated. Time partitions to the hour are automatic.`}
        />
      )}
      {partitions.length > 0 && <Text variant="body-sm-normal" color="subtle">{`Searches on the new dataset can skip files by _time (hour), then ${partitions.join(', ')}.`}</Text>}
    </div>
  );
}
