// Stored-document versions and migrations. Every run document carries `v`. When a change alters what
// is stored, bump RUN_SCHEMA_VERSION and add a step that turns version N into N + 1; getRun applies
// the steps in order, so a document of any age reads as the current shape. Fields added as optional
// ("missing on older runs = …") need no step.
//
// A document newer than this code (written after an upgrade, read after a downgrade) is never
// changed: the engine leaves it alone and the UI says so, so an old version can't damage it.

import type { Run } from './types.js';

export const RUN_SCHEMA_VERSION = 2;

/** step[n] upgrades a version-n document to version n + 1. */
type Step = (doc: Record<string, unknown>) => Record<string, unknown>;
const RUN_STEPS: Record<number, Step> = {
  // Version 1: documents written before the field existed (the shape matches version 2).
  1: (doc) => ({ ...doc, v: 2 }),
};

export interface Migrated<T> {
  doc: T;
  /** The stored version, before migration. */
  from: number;
  /** Written by a newer version of the app: read-only here. */
  newer: boolean;
}

/** The stored version of a document; one without `v` is version 1. */
export function docVersion(doc: object): number {
  const v = (doc as { v?: unknown }).v;
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 1;
}

export function migrateRun(raw: Run | Record<string, unknown>): Migrated<Run> {
  const from = docVersion(raw);
  if (from > RUN_SCHEMA_VERSION) return { doc: raw as Run, from, newer: true };
  let doc = raw as Record<string, unknown>;
  for (let v = from; v < RUN_SCHEMA_VERSION; v++) {
    const step = RUN_STEPS[v];
    if (!step) throw new Error(`No migration from run schema version ${v} to ${v + 1}.`);
    doc = step(doc);
  }
  return { doc: doc as unknown as Run, from, newer: false };
}

/** True when this code may change the run (not written by a newer version of the app). */
export function canDrive(run: object): boolean {
  return docVersion(run) <= RUN_SCHEMA_VERSION;
}

export const NEWER_RUN_TEXT = 'A newer version of the app wrote this run, so this version leaves it alone. Upgrade the app to keep it going.';
