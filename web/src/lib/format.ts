export const pct = (v: number | null | undefined, digits = 0): string => (v === null || v === undefined ? 'n/a' : `${(v * 100).toFixed(digits)}%`);
export const ms = (v: number | null | undefined): string => (v === null || v === undefined ? 'n/a' : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${v.toFixed(v < 10 ? 1 : 0)} ms`);
export const sec = (v: number | null | undefined): string => (v === null || v === undefined ? 'n/a' : `${v.toFixed(1)} s`);
export const num = (v: number | null | undefined, digits = 1): string => (v === null || v === undefined ? 'n/a' : v.toFixed(digits));
export const int = (v: number | null | undefined): string => (v === null || v === undefined ? 'n/a' : Math.round(v).toLocaleString('en-US'));

export function fmtMetric(unit: string, v: number | null): string {
  if (v === null) return 'n/a';
  switch (unit) {
    case '%': return pct(v, 1);
    case 'ms': return ms(v);
    case 's': return sec(v);
    case 'req/s': return `${v.toFixed(1)} /s`;
    case 'x': return `${v.toFixed(2)}x`;
    default: return Math.round(v).toLocaleString('en-US');
  }
}

export function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

export function download(filename: string, mime: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
