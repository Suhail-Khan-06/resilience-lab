import { useEffect, useState } from 'react';
import { IS_STATIC } from './api/backend';
import { LabProvider, useLab } from './api/lab';
import { Banner } from './components/ui';
import { CompareParamsProvider } from './lib/route';
import { Compare } from './pages/Compare';
import { Demo } from './pages/Demo';
import { Docs } from './pages/Docs';
import { Lab } from './pages/Lab';
import { Overview } from './pages/Overview';
import { Topology } from './pages/Topology';

const NAV = [
  { path: '/', label: 'Overview' },
  { path: '/lab', label: 'Experiment Lab' },
  { path: '/topology', label: 'Service Topology' },
  { path: '/compare', label: 'Benchmark Comparison' },
  { path: '/docs', label: 'Documentation' },
] as const;

function useHash(): string {
  const [hash, setHash] = useState(() => window.location.hash.slice(1) || '/');
  useEffect(() => {
    const on = () => setHash(window.location.hash.slice(1) || '/');
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return hash;
}

function ConnectionBadge() {
  const { connection } = useLab();
  if (connection === 'static') return <span className="badge warn">Static recorded view (no backend)</span>;
  if (connection === 'open') return <span className="badge ok"><span className="dot up" /> Live connection</span>;
  if (connection === 'connecting') return <span className="badge"><span className="dot unknown" /> Connecting</span>;
  return <span className="badge bad"><span className="dot down" /> Connection lost, retrying</span>;
}

function Shell() {
  const hash = useHash();
  const [path] = hash.split('?');
  const { config, connection } = useLab();
  const page = (() => {
    switch (path) {
      case '/lab': return <Lab />;
      case '/topology': return <Topology />;
      case '/compare': return <Compare />;
      case '/docs': return <Docs />;
      case '/demo': return <Demo />;
      default: return <Overview />;
    }
  })();
  return (
    <div className="shell">
      <a className="skip" href="#main">Skip to content</a>
      <aside className="side">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 32 32"><path d="M4 17h6l4-10 5 18 4-8h5" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </span>
          ResilienceLab
        </div>
        <nav className="nav" aria-label="Main">
          {NAV.map((n) => (
            <a key={n.path} href={`#${n.path}`} aria-current={path === n.path || (n.path === '/' && path === '/demo') ? 'page' : undefined}>
              {n.label}
            </a>
          ))}
        </nav>
        <div className="side-foot">
          {IS_STATIC ? 'Static build: recorded experiments only' : config ? `v${config.version} · ${config.profile.name} profile · ${config.deployment === 'process' ? 'child-process services' : 'container services'}` : ''}
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <ConnectionBadge />
          {config && !IS_STATIC && <span className="badge">{config.profile.name === 'public' ? 'Public deployment (bounded)' : 'Local deployment'}</span>}
          <span className="grow" />
          <a href="https://github.com/Suhail-Khan-06/resilience-lab" target="_blank" rel="noreferrer">Source on GitHub</a>
        </header>
        <main id="main" className="page">
          {IS_STATIC && (
            <Banner kind="static">
              <b>This is not live infrastructure.</b> You are viewing the static GitHub Pages build. Charts and tables show experiments that were really executed by the benchmark CLI on the machine recorded in each report and committed to the repository. Pressing Run replays the recorded timeline (4x speed); it does not send any traffic. Run the project locally or open the live deployment for real fault injection.
            </Banner>
          )}
          {!IS_STATIC && connection === 'lost' && <Banner kind="bad">Connection to the backend was lost. Data on this page may be stale. Retrying automatically.</Banner>}
          {page}
        </main>
      </div>
    </div>
  );
}

export function App() {
  return (
    <LabProvider>
      <CompareParamsProvider>
        <Shell />
      </CompareParamsProvider>
    </LabProvider>
  );
}
