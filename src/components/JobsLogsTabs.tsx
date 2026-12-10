// One menu item, Jobs and logs: Search jobs and Logs are its two tabs.
import { TabNav } from '@capra/core';

export default function JobsLogsTabs({ active }: { active: 'jobs' | 'logs' }) {
  return (
    <TabNav aria-label="Jobs and logs" activeKey={active} items={[
      { key: 'jobs', name: 'Search jobs', href: '/jobs' },
      { key: 'logs', name: 'Logs', href: '/logs' },
    ]} />
  );
}
