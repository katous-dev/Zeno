'use client';

import {
  type ReactNode,
  createContext,
  useContext,
  useEffect,
} from 'react';

interface PortalSlotContextValue {
  setSideSheet: (node: ReactNode) => void;
}

const PortalSlotContext = createContext<PortalSlotContextValue | null>(null);

export function PortalSlotProvider({
  setSideSheet,
  children,
}: {
  setSideSheet: (node: ReactNode) => void;
  children: ReactNode;
}) {
  return (
    <PortalSlotContext.Provider value={{ setSideSheet }}>
      {children}
    </PortalSlotContext.Provider>
  );
}

/**
 * Registers `sideSheet` into `PortalLayout`'s `AppShell` slot when mounted inside `PortalLayout`.
 * Returns `true` if handled by `PortalLayout`, or `false` when rendered standalone (e.g. unit tests)
 * so the caller can render `sideSheet` inline.
 */
export function usePortalSideSheet(sideSheet: ReactNode): boolean {
  const ctx = useContext(PortalSlotContext);
  const setSideSheet = ctx?.setSideSheet;

  useEffect(() => {
    if (!setSideSheet) {
      return;
    }
    setSideSheet(sideSheet);
  }, [setSideSheet, sideSheet]);

  useEffect(() => {
    if (!setSideSheet) {
      return;
    }
    return () => {
      setSideSheet(null);
    };
  }, [setSideSheet]);

  return Boolean(setSideSheet);
}
