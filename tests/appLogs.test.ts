import { describe, expect, it } from 'vitest';
import { appLogsQuery, mergeLogRows, parseLogRow, runLogRows } from '../shared/appLogs.ts';

describe('Logs page: the app\'s own lines', () => {
  it('reads only this app\'s lines from cribl_internal_logs', () => {
    const q = appLogsQuery({ limit: 50 });
    expect(q).toMatch(/^cribl dataset="cribl_internal_logs" /);
    expect(q).toContain('stats.appId == "search-splitter"');
    expect(q).toContain('cid == "app:search-splitter"');
    expect(q).toContain('channel startswith "search_splitter_alert_"');
    expect(q).toContain('message != "tick complete"');
    expect(q).toMatch(/\| limit 50$/);
    // Search terms can't use startswith (Cribl: "no viable alternative"); it must be in the where.
    expect(q.split(' | ')[0]).not.toContain('startswith');
  });

  it('narrows to one run and to warnings and errors', () => {
    const q = appLogsQuery({ runId: 'mxc8nyxjbw691', errorsOnly: true });
    expect(q).toContain('and _raw contains "mxc8nyxjbw691"');
    expect(q).toContain('stats.status in ("failed", "canceled")');
    expect(q).not.toContain('/log/notifications.log');
    expect(appLogsQuery({ limit: 99999 })).toMatch(/limit 1000$/);
  });

  it('turns a canceled run search into a warning with its run and job (live row shape)', () => {
    const r = parseLogRow({ _time: 1796586756.151, area: 'search', level: 'info', channel: 'SearchAuditLogger', message: 'search finished', job: '1796586720819.ovCqvJ', status: 'canceled', q: 'dataset="aws_s3_flowlogs_v2" | extend sc_route="mxc8nyxjbw691_send" | send tee=true', elapsed: 34111, found: 21078, reason: '' });
    expect(r).toMatchObject({ at: 1796586756151, area: 'search', level: 'warn', jobId: '1796586720819.ovCqvJ', runId: 'mxc8nyxjbw691' });
    expect(r.message).toBe('Search canceled (34 s, 21,078 events)');
    expect(parseLogRow({ _time: 1, area: 'search', message: 'search finished', status: 'failed', q: 'x | where sc_run == "abcdef12"', reason: 'boom' })).toMatchObject({ level: 'error', runId: 'abcdef12', message: 'Search failed: boom' });
  });

  it('shows a fired alert notification with the run it was about (live row shape)', () => {
    const r = parseLogRow({ _time: 1796598362.911, area: 'notification', channel: 'search_splitter_alert_system_email_8nxobv_notify', message: 'Search Splitter run alert.\n{"_time":1796597951,"run_name":"bb","status":"completed","run_id":"mxcftf5b3mk60"}' });
    expect(r).toMatchObject({ area: 'notification', level: 'info', runId: 'mxcftf5b3mk60', message: 'Cribl sent the alert notification system_email_8nxobv' });
  });

  it('adds each run\'s own log and merges newest first', () => {
    const runs = [{ id: 'r1', config: { name: 'one' }, log: [{ at: 10, level: 'info', message: 'a' }, { at: 30, level: 'warn', message: 'b', chunkId: 'c1' }] }] as never;
    expect(runLogRows(runs, { errorsOnly: true }).map((r) => r.message)).toEqual(['b']);
    expect(runLogRows(runs, { since: 20 })).toEqual([{ at: 30, area: 'run', level: 'warn', message: 'b', runId: 'r1', runName: 'one', detail: 'Chunk c1' }]);
    expect(runLogRows(runs, { runId: 'other' })).toEqual([]);
    const merged = mergeLogRows(runLogRows(runs), [{ at: 20, area: 'search', level: 'info', message: 's' }], 2);
    expect(merged.map((r) => r.at)).toEqual([30, 20]);
  });

  it('test alerts (Send test alert) say so and link to no run', () => {
    const row = parseLogRow({ _time: 1796601900, area: 'notification', channel: 'search_splitter_alert_system_notifications_notify', message: 'Search Splitter run alert.\n{"run_id":"testalertmxabc12","status":"test"}' });
    expect(row.message).toBe('Cribl sent the test alert notification system_notifications');
    expect(row.runId).toBeUndefined();
    const search = parseLogRow({ _time: 1796601900, area: 'search', message: 'search finished', status: 'completed', q: 'print run_id="testalertmxabc12" | export to lake search_splitter_alerts' });
    expect(search.runId).toBeUndefined();
  });
});
