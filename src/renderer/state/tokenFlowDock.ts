import { clamp } from '@core/panelLayout';
import { createPersisted } from './persisted';

/** Width limits of the token flow panel docked beside the session pages (the flow canvas needs ~360px of its own). */
export const DOCK_WIDTH = [420, 1100] as const;

export interface TokenFlowDock {
  open: boolean;
  width: number;
}

const DEFAULT: TokenFlowDock = { open: false, width: 520 };

/** Token flow shown beside "one session" / "all sessions" (remembered per machine). */
export const tokenFlowDock = createPersisted<TokenFlowDock>('cvis.tokenFlowDock', DEFAULT, (raw) => {
  const r = (raw ?? {}) as Partial<TokenFlowDock>;
  return { open: r.open === true, width: clamp(typeof r.width === 'number' ? r.width : DEFAULT.width, DOCK_WIDTH) };
});
