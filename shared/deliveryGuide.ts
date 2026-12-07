// What each delivery method does and why you'd pick it, in one place. Welcome's example run,
// New run's goals and its Delivery choice all show the same text, so the screens explain the
// options the same way (and Help can say the same).

export type DeliveryKey = 'direct' | 'lake' | 'export-lake' | 'export-search' | 'search';

export interface DeliveryGuide {
  label: string;
  /** One line for a tile: what it's best for. */
  bestFor: string;
  /** What happens to each chunk's events. */
  what: string;
  /** Why and when you'd choose it. */
  why: string;
  /** What it costs or what to watch for. */
  watch: string;
  /** What is left when the run ends. */
  after: string;
}

export const DELIVERY_ORDER: DeliveryKey[] = ['lake', 'direct', 'export-lake', 'export-search', 'search'];

export const DELIVERY_GUIDE: Record<DeliveryKey, DeliveryGuide> = {
  direct: {
    label: 'Direct to Stream',
    bestFor: 'Fastest replay into Stream',
    what: 'Each chunk’s search ends in send, so its events go to a Stream Worker Group (its Cribl HTTP Source) as soon as the chunk finishes. Stream’s Routes, or a Route the app adds for Destinations you pick, deliver them on.',
    why: 'The fastest way to backfill or replay a long range into anything Stream can reach, such as a SIEM, S3 or another tool. Every Search executor sends in parallel and nothing is stored on the way.',
    watch: 'Events leave as each chunk finishes, so the totals are checked afterwards, from what send reported, not before delivery. A chunk that fails part-way and is retried can send some events twice. Sending to chosen Destinations needs you to commit and deploy the Worker Group in Stream.',
    after: 'The events in their destinations. With Keep the results on (the default), each chunk’s search job also holds what it sent. A Route just for the run is removed at the end; a reusable Route stays for the next run.',
  },
  lake: {
    label: 'Lake cache',
    bestFor: 'Check totals first, then deliver once',
    what: 'Each chunk writes its events to a temporary Cribl Lake dataset. When every chunk is in, the app checks the totals, then sends from the cache once to up to five destinations (Stream, a Lake dataset, Lakehouse) and deletes the cache.',
    why: 'Nothing is delivered until the whole range is collected and the counts match, and a retried chunk only rewrites the cache. So the destinations get no partial runs and no duplicates, and one read of the source can feed several destinations.',
    watch: 'Slower than Direct to Stream, because the data is written twice, and it uses Lake storage while the run is active. Cribl.Cloud only.',
    after: 'The destinations’ data. The cache dataset is deleted after delivery.',
  },
  'export-lake': {
    label: 'Export to Lake',
    bestFor: 'Keep a copy in a Lake dataset',
    what: 'Each chunk writes its events to a Cribl Lake dataset you keep: an existing one, or a new one with the retention you choose.',
    why: 'To keep a filtered, reshaped or long-range copy in Lake for later searching or replay, without going through Stream.',
    watch: 'The dataset costs Lake storage until its retention expires. With Tag events on (the default) every event carries sc_run and sc_try, so counts are exact per chunk and rows from a failed try can be found and excluded.',
    after: 'The Lake dataset and its events.',
  },
  'export-search': {
    label: 'Export to Lakehouse',
    bestFor: 'Fast searches, or migrate Lake or S3',
    what: 'Each chunk writes its events to a Search dataset on a Lakehouse engine.',
    why: 'Lakehouse datasets answer searches much faster than Lake or S3. Use it to migrate Lake or S3 data into Lakehouse, or to build a fast dataset for dashboards and investigations.',
    watch: 'Needs a Lakehouse engine, billed by its size. The app can create one, only after you confirm it at Start. Events are tagged like Export to Lake.',
    after: 'The Search dataset on its engine. An engine the run created stays too: the app never deletes or resizes engines.',
  },
  search: {
    label: 'Search only',
    bestFor: 'Search or summarize a long range',
    what: 'The app only runs the searches. Each chunk’s results stay in Cribl Search history, where the app’s Results tab and job viewer can read them. Nothing is written anywhere else.',
    why: 'To search or summarize months of data that one search couldn’t handle within its row and time limits, for example counting events by hour over a year, or finding every match of an indicator.',
    watch: 'Results expire with Search job retention. Nothing is delivered, so use another method if the events need to go somewhere.',
    after: 'Only the search jobs in Search history.',
  },
};
