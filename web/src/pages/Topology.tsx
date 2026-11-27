import { useMemo, useState } from 'react';
import { Background, Controls, Handle, MarkerType, Position, ReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { SERVICE_EDGES, type BreakerState, type ServiceHealth, type ServiceName } from '@shared/types';
import { backend, IS_STATIC } from '../api/backend';
import { useLab } from '../api/lab';
import { Banner, Card, Empty } from '../components/ui';
import { ms } from '../lib/format';

type NodeData = { service?: ServiceName; health?: ServiceHealth; label: string; sub: string; selected: boolean; kind: 'service' | 'client' } & Record<string, unknown>;

function ServiceNode({ data }: NodeProps<Node<NodeData>>) {
  const h = data.health;
  const faulted = h?.fault && (h.fault.latencyMs > 0 || h.fault.errorRate > 0 || h.fault.timeoutRate > 0);
  const cls = data.kind === 'client' ? 'node' : `node ${h?.status === 'up' ? 'up' : h?.status === 'down' ? 'down' : ''} ${faulted ? 'faulted' : ''}`;
  return (
    <div className={cls} style={data.selected ? { outline: '2px solid var(--accent)' } : undefined}>
      <Handle type="target" position={Position.Left} />
      <h4>
        {data.kind === 'service' && <span className={`dot ${h?.status ?? 'unknown'}`} />}
        {data.label}
      </h4>
      <div className="muted">{data.sub}</div>
      {data.kind === 'service' && (
        <div style={{ marginTop: 6 }}>
          <div>probe {ms(h?.latencyMs)} · in flight {h?.inFlight ?? 'n/a'} · queued {h?.queueDepth ?? 'n/a'}</div>
          {faulted && h?.fault && (
            <div style={{ color: 'var(--warn)', fontWeight: 650 }}>
              fault: {h.fault.latencyMs > 0 ? `+${h.fault.latencyMs}ms ` : ''}{h.fault.errorRate > 0 ? `${Math.round(h.fault.errorRate * 100)}% err ` : ''}{h.fault.timeoutRate > 0 ? `${Math.round(h.fault.timeoutRate * 100)}% hang` : ''}
            </div>
          )}
          {h?.status === 'down' && <div style={{ color: 'var(--bad)', fontWeight: 650 }}>process down</div>}
        </div>
      )}
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const nodeTypes = { svc: ServiceNode };
const POS: Record<string, { x: number; y: number }> = {
  client: { x: 0, y: 120 },
  gateway: { x: 250, y: 120 },
  catalog: { x: 520, y: 0 },
  order: { x: 520, y: 240 },
  payment: { x: 790, y: 240 },
};
const SUB: Record<string, string> = {
  client: 'seeded, open-loop, bounded',
  gateway: 'rate limiter · bulkheads · breakers',
  catalog: 'reads (idempotent)',
  order: 'idempotency keys · fallbacks',
  payment: 'idempotent charges',
};

const breakerColor = (s: BreakerState | undefined) => (s === 'open' ? 'var(--bad)' : s === 'half_open' ? 'var(--warn)' : 'var(--text-3)');

export function Topology() {
  const { config, health, running, progress, connection } = useLab();
  const canRestart = (config?.profile.globalControls ?? true) && !IS_STATIC;
  const [selected, setSelected] = useState<ServiceName | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const byName = useMemo(() => new Map(health.map((h) => [h.name, h])), [health]);

  const nodes: Node<NodeData>[] = useMemo(
    () => [
      { id: 'client', type: 'svc', position: POS.client!, data: { label: 'Workload generator', sub: SUB.client!, selected: false, kind: 'client' }, draggable: false },
      ...(['gateway', 'catalog', 'order', 'payment'] as ServiceName[]).map((n) => ({
        id: n,
        type: 'svc',
        position: POS[n]!,
        draggable: false,
        data: { service: n, health: byName.get(n), label: n[0]!.toUpperCase() + n.slice(1), sub: SUB[n]!, selected: selected === n, kind: 'service' as const },
      })),
    ],
    [byName, selected],
  );

  const edges: Edge[] = useMemo(() => {
    const flow = Boolean(running);
    const list: Edge[] = [{ id: 'client-gateway', source: 'client', target: 'gateway', animated: flow, markerEnd: { type: MarkerType.ArrowClosed }, style: { stroke: 'var(--text-3)', strokeWidth: 2 } }];
    for (const e of SERVICE_EDGES) {
      const state = byName.get(e.from)?.breakers?.[e.to];
      const down = byName.get(e.to)?.status === 'down';
      const color = down ? 'var(--bad)' : breakerColor(state);
      list.push({
        id: `${e.from}-${e.to}`,
        source: e.from,
        target: e.to,
        animated: flow && state !== 'open' && !down,
        label: state ? `breaker: ${state.replace('_', '-')}` : undefined,
        labelStyle: { fill: color, fontWeight: 700, fontSize: 11 },
        labelBgStyle: { fill: 'var(--surface)' },
        markerEnd: { type: MarkerType.ArrowClosed, color },
        style: { stroke: color, strokeWidth: state === 'open' || down ? 3 : 2, strokeDasharray: state === 'open' || down ? '6 4' : undefined },
      });
    }
    return list;
  }, [byName, running]);

  const sel = selected ? byName.get(selected) : undefined;
  const restart = async () => {
    if (!selected) return;
    setBusy(true);
    setMsg(null);
    try {
      await backend.restartService(selected);
      setMsg(`${selected} restarted.`);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Service Topology</h1>
          <p>Dependency graph of the bundled services. Node borders show process health, dashed borders show an active injected fault, edge colours show circuit breaker state (grey closed, amber half-open, red open or dependency down). Edges animate while an experiment sends traffic.</p>
        </div>
        {running && progress && <span className="badge info">experiment running: {progress.label ?? 'preparing'} · {progress.phase ?? ''}</span>}
      </div>
      {IS_STATIC ? (
        <Banner kind="static">The static build has no running services, so health, faults and breaker states cannot be shown. The graph below shows the dependency structure only.</Banner>
      ) : connection === 'lost' ? (
        <Banner kind="bad">Live data unavailable: connection lost.</Banner>
      ) : health.length === 0 ? (
        <Banner>Waiting for the first health snapshot...</Banner>
      ) : null}
      <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 1fr) minmax(240px, 300px)' }}>
        <div className="flow" role="group" aria-label="Service dependency graph">
          <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView fitViewOptions={{ padding: 0.04, maxZoom: 1.2 }} nodesConnectable={false} elementsSelectable onNodeClick={(_, n) => setSelected(n.data.service ?? null)} onPaneClick={() => setSelected(null)} minZoom={0.4} maxZoom={1.5} proOptions={{ hideAttribution: true }}>
            <Background gap={20} color="var(--border)" />
            <Controls showInteractive={false} />
          </ReactFlow>
        </div>
        <Card title={sel ? `${sel.name} details` : 'Details'}>
          {!sel ? (
            <Empty>Select a service in the graph.</Empty>
          ) : (
            <div className="stack small">
              <div className="row"><span className={`badge ${sel.status === 'up' ? 'ok' : 'bad'}`}>{sel.status}</span><span className="mono">{sel.url}</span></div>
              <div>pid <b className="mono">{sel.pid ?? 'n/a'}</b> · restarts <b>{sel.restarts}</b></div>
              <div>started: {sel.startedAt ? new Date(sel.startedAt).toLocaleTimeString() : 'n/a'}</div>
              <div>health probe latency: <b>{ms(sel.latencyMs)}</b></div>
              <div>in flight <b>{sel.inFlight ?? 'n/a'}</b> · queued <b>{sel.queueDepth ?? 'n/a'}</b></div>
              <div>fault: {sel.fault ? <code>{JSON.stringify({ latencyMs: sel.fault.latencyMs, errorRate: sel.fault.errorRate, timeoutRate: sel.fault.timeoutRate })}</code> : 'n/a'}</div>
              <div>breakers: {Object.keys(sel.breakers).length ? Object.entries(sel.breakers).map(([t, s]) => `${t}: ${s}`).join(', ') : 'none configured'}</div>
              <div>
                <button className="sm" onClick={restart} disabled={busy || running || !canRestart}>Restart process</button>
                {!canRestart && <p className="small muted" style={{ marginTop: 6 }}>{IS_STATIC ? 'Not available in the static build.' : 'Manual restart is disabled on the public deployment so one visitor cannot disrupt another. Experiments still kill and restart services automatically.'}</p>}
              </div>
              {msg && <div role="status">{msg}</div>}
            </div>
          )}
        </Card>
      </div>
    </>
  );
}
