import { Radio, RadioGroup, Text } from '@capra/core';
import type { LakeFormat } from '../../../shared/types';

interface Props {
  format: LakeFormat | undefined;
  setFormat: (f: LakeFormat) => void;
  name?: string;
}

/**
 * Format of a new Lake dataset; Parquet unless the user picks JSON. Time partitions (to the hour) are
 * automatic. Lake Partitions on other fields are left out on purpose: many distinct values make
 * Stream Workers keep many files open, which slows writing.
 */
export default function LakeLayoutFields({ format, setFormat, name = 'lake-format' }: Props) {
  return (
    <div className="stack-sm">
      <Text variant="body-sm-semibold">Format</Text>
      <RadioGroup name={name} aria-label="Format" layout="horizontal" value={format ?? 'parquet'} onChange={(e) => setFormat(e.target.value as LakeFormat)}>
        <Radio value="parquet">Parquet (faster searches)</Radio>
        <Radio value="json">JSON</Radio>
      </RadioGroup>
      <Text variant="body-xs-normal" color="subtle">Cribl Lake files events by _time down to the hour (%Y/%m/%d/%H) automatically.</Text>
    </div>
  );
}
