import { describe, expect, it } from 'vitest';
import { credentialComplete, credentialsFor, describeCredential, upsertCredential } from '../shared/credentials';
import { KvStore, RunStore } from '../shared/store';
import { FakeCribl } from './fakeCribl';

describe('saved sign-ins', () => {
  it('adds, replaces by name and lists per tool, newest first', () => {
    let l = upsertCredential([], { name: 'Splunk prod', tool: 'splunk', method: 'token', values: { token: 'a' } }, 1);
    l = upsertCredential(l, { name: 'Splunk lab', tool: 'splunk', method: 'basic', values: { user: 'u', password: 'p' } }, 2);
    l = upsertCredential(l, { name: 'splunk PROD', tool: 'splunk', method: 'token', values: { token: 'b' } }, 3);
    expect(l).toHaveLength(2);
    expect(l[0]).toMatchObject({ id: 'splunk_prod', values: { token: 'b' }, createdAt: 1, updatedAt: 3 });
    expect(credentialsFor(l, 'splunk').map((c) => c.id)).toEqual(['splunk_prod', 'splunk_lab']);
    expect(credentialsFor(l, 'datadog')).toEqual([]);
    expect(credentialComplete(l[1], ['user', 'password'])).toBe(true);
    expect(credentialComplete(l[1], ['token'])).toBe(false);
  });
  it('never describes the values themselves', () => {
    const d = describeCredential({ id: 'x', name: 'x', tool: 'splunk', method: 'basic', values: { user: 'admin', password: 's3cret' }, host: 'sh:8089', createdAt: 0, updatedAt: 0 });
    expect(d).toBe('user, password · last used for sh:8089');
    expect(d).not.toContain('s3cret');
  });
  it('keeps each user\'s list under their own key', async () => {
    const store = new RunStore(new KvStore(new FakeCribl().fetch, '/api/v1'));
    await store.saveCredentials('u1', upsertCredential([], { name: 'a', tool: 'splunk', method: 'token', values: { token: 't' } }, 1));
    expect(await store.credentials('u1')).toHaveLength(1);
    expect(await store.credentials('u2')).toEqual([]);
  });
});
