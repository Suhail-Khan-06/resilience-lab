import { createContext, useContext, useState, type ReactNode } from 'react';

/** Remembers which experiment the comparison page should open (set by Lab/Demo/Overview before navigating). */
interface Ctx {
  selectedId: string | null;
  select: (id: string | null) => void;
}
const C = createContext<Ctx>({ selectedId: null, select: () => undefined });

export function CompareParamsProvider({ children }: { children: ReactNode }) {
  const [selectedId, select] = useState<string | null>(null);
  return <C.Provider value={{ selectedId, select }}>{children}</C.Provider>;
}
export const useCompareSelection = () => useContext(C);

export function go(path: string): void {
  window.location.hash = path;
}
