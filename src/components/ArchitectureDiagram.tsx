/**
 * How Search Splitter moves data: sources → planner → parallel chunk searches → optional Lake cache
 * (counts checked) → destinations, with a notification when the run ends. Plain SVG; every colour
 * comes from Capra tokens in App.css (.arch-*), so it reads in light and dark themes.
 */

const CHUNK_COLS = 12;
const CHUNK_ROWS = 6;

function Pill({ x, y, w, label, tone = 'neutral' }: { x: number; y: number; w: number; label: string; tone?: 'neutral' | 'accent' | 'success' }) {
  return (
    <g>
      <rect className={`arch-pill arch-pill-${tone}`} x={x} y={y} width={w} height={32} rx={8} />
      <text className="arch-pill-text" x={x + w / 2} y={y + 20} textAnchor="middle">{label}</text>
    </g>
  );
}

function Step({ x, n, label }: { x: number; n: number; label: string }) {
  return (
    <g>
      <circle className="arch-step" cx={x} cy={30} r={12} />
      <text className="arch-step-n" x={x} y={34} textAnchor="middle">{n}</text>
      <text className="arch-step-label" x={x + 20} y={35}>{label}</text>
    </g>
  );
}

function ChunkRow({ y, label, status, tone }: { y: number; label: string; status: string; tone: 'success' | 'running' | 'warning' }) {
  return (
    <g>
      <rect className="arch-row" x={472} y={y} width={168} height={28} rx={6} />
      <circle className={`arch-dot arch-dot-${tone}`} cx={488} cy={y + 14} r={5} />
      <text className="arch-small" x={500} y={y + 18}>{label}</text>
      <text className="arch-small arch-subtle" x={628} y={y + 18} textAnchor="end">{status}</text>
    </g>
  );
}

export default function ArchitectureDiagram() {
  const cells = [];
  for (let r = 0; r < CHUNK_ROWS; r++)
    for (let c = 0; c < CHUNK_COLS; c++) {
      const i = r * CHUNK_COLS + c;
      cells.push(<rect key={i} className={i < 41 ? 'arch-cell arch-cell-done' : i < 45 ? 'arch-cell arch-cell-run' : 'arch-cell'} x={254 + c * 12} y={150 + r * 12} width={9} height={9} rx={2} />);
    }

  return (
    <figure className="arch">
      <svg viewBox="0 0 1120 410" role="img" aria-labelledby="arch-title arch-desc" className="arch-svg">
        <title id="arch-title">How Search Splitter works</title>
        <desc id="arch-desc">
          One large search over your datasets goes to Search Splitter, which plans it as many small chunk searches. Cribl Search runs the chunks in
          parallel with retries and schedules. Results go directly to the destinations, or first to a Lake cache whose counts are checked against
          the source, then to up to five destinations: Cribl Stream, Lake datasets and Lakehouse datasets. A notification is sent when the run ends.
        </desc>
        <defs>
          <marker id="arch-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" className="arch-arrowhead" />
          </marker>
        </defs>

        <Step x={28} n={1} label="Pick the data" />
        <Step x={248} n={2} label="Plan the chunks" />
        <Step x={468} n={3} label="Run the searches" />
        <Step x={712} n={4} label="Check the counts" />
        <Step x={926} n={5} label="Deliver" />

        {/* 1. Sources */}
        <rect className="arch-box" x={16} y={60} width={176} height={250} rx={12} />
        <text className="arch-title" x={32} y={90}>Your data</text>
        <text className="arch-small arch-subtle" x={32} y={110}>a query, or several datasets</text>
        <Pill x={32} y={126} w={144} label="Cribl Lake" />
        <Pill x={32} y={166} w={144} label="Lakehouse" />
        <Pill x={32} y={206} w={144} label="S3 and federated" />
        <Pill x={32} y={246} w={144} label="Any Search dataset" />
        <text className="arch-small arch-subtle" x={32} y={296}>e.g. a full year, petabytes</text>

        {/* 2. Planner */}
        <rect className="arch-box arch-box-accent" x={236} y={60} width={176} height={250} rx={12} />
        <text className="arch-title" x={252} y={90}>Search Splitter</text>
        <text className="arch-small arch-subtle" x={252} y={110}>splits one search into</text>
        <text className="arch-small arch-subtle" x={252} y={126}>many small ones</text>
        {cells}
        <text className="arch-small" x={252} y={250}>1 year → 365 daily chunks</text>
        <text className="arch-small arch-subtle" x={252} y={268}>by time window, or by</text>
        <text className="arch-small arch-subtle" x={252} y={284}>expected results per chunk</text>

        {/* 3. Cribl Search */}
        <rect className="arch-box" x={456} y={60} width={200} height={250} rx={12} />
        <text className="arch-title" x={472} y={90}>Cribl Search</text>
        <text className="arch-small arch-subtle" x={472} y={110}>chunks run in parallel</text>
        <ChunkRow y={126} label="Jan 1" status="done" tone="success" />
        <ChunkRow y={160} label="Jan 2" status="done" tone="success" />
        <ChunkRow y={194} label="Jan 3" status="running" tone="running" />
        <ChunkRow y={228} label="Jan 4" status="retry 2" tone="warning" />
        <text className="arch-small arch-subtle" x={472} y={282}>retries · schedules</text>
        <text className="arch-small arch-subtle" x={472} y={298}>pause · resume · resize</text>

        {/* 4. Lake cache (optional) */}
        <rect className="arch-box arch-box-dashed" x={700} y={110} width={170} height={150} rx={12} />
        <text className="arch-title" x={716} y={140}>Lake cache</text>
        <text className="arch-small arch-subtle" x={716} y={158}>optional, temporary</text>
        <text className="arch-small" x={716} y={188}>✓ counts checked</text>
        <text className="arch-small" x={716} y={204}>against the source</text>
        <text className="arch-small arch-subtle" x={716} y={234}>collect once,</text>
        <text className="arch-small arch-subtle" x={716} y={250}>deliver many times</text>

        {/* 5. Destinations */}
        <rect className="arch-box arch-box-success" x={914} y={60} width={190} height={250} rx={12} />
        <text className="arch-title" x={930} y={90}>Destinations</text>
        <text className="arch-small arch-subtle" x={930} y={110}>up to five, any mix</text>
        <Pill x={930} y={126} w={158} label="Cribl Stream" tone="success" />
        <Pill x={930} y={166} w={158} label="Cribl Lake dataset" tone="success" />
        <Pill x={930} y={206} w={158} label="Lakehouse dataset" tone="success" />
        <text className="arch-small arch-subtle" x={930} y={266}>new datasets and engines</text>
        <text className="arch-small arch-subtle" x={930} y={282}>can be created by the run</text>

        {/* Flow */}
        <line className="arch-flow" x1={192} y1={185} x2={232} y2={185} markerEnd="url(#arch-arrow)" />
        <line className="arch-flow" x1={412} y1={185} x2={452} y2={185} markerEnd="url(#arch-arrow)" />
        <line className="arch-flow" x1={656} y1={185} x2={696} y2={185} markerEnd="url(#arch-arrow)" />
        <line className="arch-flow" x1={870} y1={185} x2={910} y2={185} markerEnd="url(#arch-arrow)" />
        <path className="arch-flow arch-flow-alt" d="M 656 292 L 910 292" markerEnd="url(#arch-arrow)" />
        <text className="arch-small arch-subtle" x={783} y={284} textAnchor="middle">or deliver each chunk directly</text>

        {/* Notification */}
        <path className="arch-flow" d="M 1009 310 L 1009 346" markerEnd="url(#arch-arrow)" />
        <rect className="arch-box arch-box-info" x={236} y={350} width={868} height={44} rx={10} />
        <text className="arch-pill-text" x={670} y={377} textAnchor="middle">
          Run finished → Cribl notification target: Slack, email, PagerDuty, webhook or SNS
        </text>
      </svg>
    </figure>
  );
}
