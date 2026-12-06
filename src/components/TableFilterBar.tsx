import { BooleanPillter, Text, TextField } from '@capra/core';
import { fmtNum } from '../lib/format';

export interface FilterPill {
  id: string;
  label: string;
  count: number;
}

/**
 * Filter box, optional status pills and a "showing N of M" count above a table. Used where the
 * table has no row selection (Capra's FilterToolbar needs controlled selection).
 */
export default function TableFilterBar({
  label,
  value,
  onChange,
  shown,
  total,
  pills,
  pill,
  onPill,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  shown: number;
  total: number;
  pills?: FilterPill[];
  pill?: string;
  onPill?: (id: string) => void;
}) {
  return (
    <div className="row-between">
      <div className="row">
        <div className="filter-box">
          <TextField aria-label={label} value={value} onChange={onChange} placeholder={label} />
        </div>
        {pills?.filter((p) => p.id === 'all' || p.count > 0).map((p) => (
          <BooleanPillter key={p.id} label={`${p.label} (${fmtNum(p.count)})`} checked={pill === p.id} onPress={() => onPill?.(p.id)} />
        ))}
      </div>
      <Text variant="body-sm-normal" color="subtle">{shown === total ? `${fmtNum(total)} shown` : `${fmtNum(shown)} of ${fmtNum(total)} shown`}</Text>
    </div>
  );
}
