import { useLab } from '../api/lab';
import { Card } from '../components/ui';

function ArchitectureDiagram() {
  const box = (x: number, y: number, w: number, title: string, sub: string, accent = false) => (
    <g>
      <rect x={x} y={y} width={w} height={62} rx={8} fill="var(--surface)" stroke={accent ? 'var(--accent)' : 'var(--border)'} strokeWidth={accent ? 2 : 1.5} />
      <text x={x + w / 2} y={y + 26} textAnchor="middle" fontSize={13} fontWeight={700} fill="var(--text)">{title}</text>
      <text x={x + w / 2} y={y + 45} textAnchor="middle" fontSize={11} fill="var(--text-3)">{sub}</text>
    </g>
  );
  const arrow = (x1: number, y1: number, x2: number, y2: number, dash = false) => <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--text-3)" strokeWidth={1.6} markerEnd="url(#ah)" strokeDasharray={dash ? '5 4' : undefined} />;
  return (
    <svg viewBox="0 0 900 330" role="img" aria-label="Architecture: browser, control plane with orchestrator and load generator, gateway, catalog, order and payment services" style={{ width: '100%', height: 'auto' }}>
      <defs>
        <marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--text-3)" /></marker>
      </defs>
      <rect x={8} y={8} width={300} height={314} rx={10} fill="var(--surface-2)" stroke="var(--border)" />
      <text x={20} y={30} fontSize={12} fontWeight={700} fill="var(--text-2)">CONTROL PLANE (one Node process)</text>
      {box(24, 46, 268, 'React dashboard (static files)', 'REST + Server-Sent Events')}
      {box(24, 126, 268, 'Experiment orchestrator', 'phases · cleanup · cancellation', true)}
      {box(24, 206, 130, 'Load generator', 'open-loop, seeded')}
      {box(162, 206, 130, 'Metrics + reports', 'percentiles, JSON/CSV')}
      {arrow(158, 108, 158, 126)}
      {arrow(90, 188, 90, 206)}
      {arrow(226, 188, 226, 206)}
      <text x={20} y={300} fontSize={11} fill="var(--text-3)">service manager: spawn · kill · restart · health</text>
      <rect x={340} y={8} width={552} height={314} rx={10} fill="none" stroke="var(--border)" strokeDasharray="6 4" />
      <text x={352} y={30} fontSize={12} fontWeight={700} fill="var(--text-2)">BUNDLED SERVICES (separate OS processes / containers, 127.0.0.1)</text>
      {box(356, 150, 150, 'Gateway', 'rate limit · bulkhead · breaker')}
      {box(570, 60, 150, 'Catalog', 'reads, idempotent')}
      {box(570, 240, 150, 'Order', 'idempotency · fallbacks')}
      {box(752, 150, 126, 'Payment', 'idempotent charge')}
      {arrow(292, 237, 356, 190)}
      {arrow(506, 168, 570, 100)}
      {arrow(506, 186, 570, 262)}
      {arrow(645, 240, 645, 122)}
      {arrow(720, 262, 790, 212)}
      <text x={300} y={140} fontSize={10} fill="var(--text-3)">HTTP</text>
      <path d="M292 160 L340 160" stroke="var(--c-failed)" strokeWidth={1.6} strokeDasharray="4 3" fill="none" markerEnd="url(#ah)" />
      <text x={296} y={152} fontSize={10} fill="var(--c-failed)">admin API</text>
    </svg>
  );
}

export function Docs() {
  const { config } = useLab();
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Engineering Documentation</h1>
          <p>A condensed version of the repository docs. Longer treatments live in <code>docs/</code>: ARCHITECTURE, ALGORITHMS, DESIGN_DECISIONS, BENCHMARK_METHODOLOGY, DEPLOYMENT, TESTING and LIMITATIONS.</p>
        </div>
      </div>

      <Card title="System architecture">
        <ArchitectureDiagram />
        <div className="prose small">
          <ul>
            <li>Four independent HTTP services run as separate processes. Gateway calls catalog and order; order calls catalog and payment, so a payment failure surfaces as an order failure at the gateway.</li>
            <li>The control plane is the only component that talks to the services' <b>admin APIs</b> (reset, inject fault, read counters), authenticated with a shared token (random per boot in process mode, set by you in Docker Compose) and reachable only on loopback or the private container network. There is no input that can name a URL, a command or a process.</li>
            <li>Services register themselves with the control plane on boot (explicit registration, used for the topology and health view; downstream URLs are fixed configuration, so a registration never changes routing); the health monitor probes <code>/health</code> and the admin state every second (every 0.5 s during runs).</li>
            <li>Every service models finite capacity: a bounded number of worker slots held for the whole request, a bounded queue, and a service time. Overload and slow dependencies therefore produce real queueing and real cascades.</li>
          </ul>
        </div>
      </Card>

      <Card title="Algorithms (implemented in this repository, no resilience libraries)">
        <div className="prose small">
          <h3>Token bucket</h3>
          <p>Capacity <i>B</i>, refill <i>r</i> tokens/s. Lazy refill on each call: <code>tokens = min(B, tokens + elapsed·r)</code>. A request is admitted if at least one token is available. O(1) time and space, no timers. Allows bursts up to <i>B</i> and a sustained rate of <i>r</i>.</p>
          <h3>Circuit breaker</h3>
          <p>Count-based sliding window (ring buffer) of the last N calls. <b>Closed</b>: record outcomes; when at least <i>minimumCalls</i> are recorded and the failure rate reaches the threshold, go <b>open</b>. <b>Open</b>: reject immediately until <i>openMs</i> elapsed, then <b>half-open</b>. <b>Half-open</b>: admit a limited number of probe calls; enough successes close the circuit (window cleared), any failure re-opens it. Timeouts, connection errors and 5xx count as failures; 4xx do not.</p>
          <h3>Retries</h3>
          <p>Exponential backoff with full jitter: <code>delay = uniform(0, min(cap, base·2^attempt))</code>. A retry happens only if the request is eligible (idempotent method, or has an idempotency key), the failure is transient (timeout, connect error, 5xx; never 4xx, open breaker or full bulkhead), attempts remain, and the <b>retry budget</b> (retries limited to a fraction of first attempts) has tokens.</p>
          <h3>Idempotency</h3>
          <p>POST /orders and POST /charge require an <code>Idempotency-Key</code>; each service stores the first result per key in a bounded LRU and replays it, so a retried request can never create a second order or charge.</p>
          <h3>Bulkhead</h3>
          <p>A semaphore with a bounded wait queue limiting concurrent calls to one dependency. With no queue, excess calls fail fast so one slow dependency cannot take every worker.</p>
          <h3>Timeouts and graceful degradation</h3>
          <p>Every downstream call carries an <code>AbortSignal.timeout</code>. With fallbacks enabled the gateway serves a stale cached catalog item (<code>x-degraded: stale-cache</code>) and the order service accepts the order as <code>pending_payment</code> (<code>x-degraded: payment-deferred</code>). These are reported as <b>degraded</b>, never as success.</p>
        </div>
      </Card>

      <Card title="Metric definitions">
        <div className="table-wrap">
          <table>
            <thead><tr><th>Metric</th><th>Definition</th></tr></thead>
            <tbody>{(config?.metricDefinitions ?? []).map((d) => <tr key={d.key}><td><b>{d.name}</b></td><td className="small">{d.definition}</td></tr>)}</tbody>
          </table>
        </div>
      </Card>

      <Card title="Engineering trade-offs">
        <div className="prose small">
          <ul>
            <li><b>Open-loop load</b> avoids coordinated omission (a slow system does not slow the generator down), but needs an in-flight cap; capped requests are counted as <code>client_dropped</code> and reported.</li>
            <li><b>Latency faults hold a worker slot</b>, which makes slow dependencies collapse capacity the way a blocking server would. A non-blocking server would degrade differently.</li>
            <li><b>Short timeouts</b> protect capacity but convert slow successes into failures. Retries improve success but add load. Breakers shed load but delay recovery. Rate limiting protects latency but sheds legitimate requests. The comparison page reports each of these costs.</li>
            <li><b>Deferring payment</b> keeps orders flowing during an outage but requires reconciliation later; this lab does not model that back-office process.</li>
            <li><b>In-memory state</b> keeps the project dependency-free and free to host, at the price of losing history on restart.</li>
          </ul>
        </div>
      </Card>

      <Card title="Deployment architecture">
        <div className="prose small">
          <ul>
            <li><b>Local, distributed (Docker Compose):</b> every service is its own container on a private network; the control plane only publishes its own port. Crashes are real container process exits restarted by Docker.</li>
            <li><b>Public, bounded (Render free web service):</b> one Node process serves the UI and API and spawns the four services as child processes on loopback. Scaled-down rates, one experiment at a time, per-client rate limits, capped duration and memory. Free instances have about 512 MB RAM and a fraction of a CPU, spin down after idle time and have ephemeral storage, so cold starts take up to a minute and history is lost on restart.</li>
            <li><b>Visitor isolation (public instance):</b> starting an experiment returns a one-time capability token that your browser keeps; only the holder can cancel it. Global reset and manual restart are disabled for visitors, while experiments still kill and restart services automatically.</li>
            <li><b>Static GitHub Pages fallback:</b> no backend at all; replays experiments that were really recorded locally, clearly labelled as not live.</li>
          </ul>
        </div>
      </Card>

      <Card title="Known limitations">
        <div className="prose small">
          <ul>
            <li>Single host and loopback networking: no packet loss, bandwidth or real network latency. Compare configurations to each other, not to production.</li>
            <li>The load generator shares CPU with the services under test.</li>
            <li>Services are models: in-memory state, simulated service times. The faults are real at the HTTP and process level.</li>
            <li>Recovery time has 0.5-1 s resolution; percentiles from small samples are unstable (see sample sizes on the comparison page).</li>
            <li>No deadline propagation: when a client gives up, upstream work already in flight continues.</li>
            <li>Public deployment results are heavily CPU-limited and not comparable with local results.</li>
          </ul>
        </div>
      </Card>
    </>
  );
}
