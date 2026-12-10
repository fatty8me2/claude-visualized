import { useEffect, useState } from 'react';
import { Tour } from './components/Onboarding';
import { SetupWizard } from './components/SetupWizard';
import { SessionList } from './components/SessionList';
import { SettingsDialog } from './components/SettingsDialog';
import { useUpdates } from './components/UpdatesSettings';
import { UpdatePopup } from './components/UpdatePopup';
import { useConfig, useHookServer, useInbox, useLiveState, useNow, usePeers, useSelected, useSessions } from './hooks';
import { useToasts } from './state/toast';
import { DockResizeHandle, SidebarResizeHandle, usePanelLayout } from './layout';
import { useReplay } from './replay';
import { useActiveOnly } from './state/activeOnly';
import { useOnboarding } from './state/onboarding';
import { useOpenSettings } from './state/openSettings';
import { usePage } from './state/page';
import { useSessionUi } from './state/sessionUi';
import { DOCK_WIDTH, tokenFlowDock } from './state/tokenFlowDock';
import { clamp } from '@core/panelLayout';
import { TokenFlowPage } from './components/TokenFlowPage';
import { PAGES } from './views/pages';
import { TitleBar } from './components/TitleBar';
import { ErrorBoundary } from './components/ErrorBoundary';

/** App shell: owns the app-level state, draws the sidebar and routes to the current page (see views/pages.tsx). */
export function App() {
  const sessionList = useSessions();
  const sessions = sessionList ?? [];
  const selected = useSelected();
  const live = useLiveState();
  const config = useConfig();
  const hookSrv = useHookServer();
  const updates = useUpdates();
  const wallNow = useNow(1000);
  const replayApi = useReplay();
  const { replay, stop } = replayApi;
  const [showSettings, setShowSettings] = useOpenSettings();
  const [collapsed, setCollapsed] = useState(false);
  const [activeOnly, setActiveOnly] = useActiveOnly();
  const [page, setPage] = usePage();
  const [dock, setDock] = tokenFlowDock.use();
  const ui = useSessionUi(selected);
  const inbox = useInbox();
  const peers = usePeers();
  const toasts = useToasts();
  /** an agent to open once its session is the selected one (inbox "show") */
  const [pendingAgent, setPendingAgent] = useState<{ sessionId: string; agentId: string } | null>(null);
  const layoutApi = usePanelLayout();
  const { layout } = layoutApi;
  const {
    onboarding,
    setOnboarding,
    openSetup,
    setupStart,
    finish: finishOnboarding,
    startTour,
  } = useOnboarding(config, () => {
    // the tour points at the sidebar and the one-session page
    setCollapsed(false);
    setPage('session');
  });
  const openSession = (id: string) => {
    void window.api.select(id);
    setPage('session');
  };

  const showAgent = (id: string, agentId: string | null) => {
    openSession(id);
    setPendingAgent(agentId && agentId !== 'main' ? { sessionId: id, agentId } : null);
  };
  useEffect(() => {
    if (pendingAgent && selected === pendingAgent.sessionId && live?.id === selected) {
      if (live.agents[pendingAgent.agentId]) ui.setAgentSel(pendingAgent.agentId);
      setPendingAgent(null);
    }
  }, [selected, live, pendingAgent]);
  // the tray menu / notifications ask for a page
  useEffect(() => window.api.onNavigate((p) => PAGES.some((x) => x.id === p) && setPage(p)), []);

  // leaving the session ends replay
  useEffect(() => {
    if (replay && replay.sessionId !== selected) stop();
  }, [selected]);

  // while a newly selected session loads, keep showing the previous one (with a loading strip) instead of an empty page
  const view = replay ? replay.view : selected && live ? live : null;
  const loadingOther = !replay && !!view && view.id !== selected;
  const now = replay ? replay.now : wallNow;
  const current = PAGES.find((p) => p.id === page) ?? PAGES[0];
  // token flow can sit beside the two session pages, scoped to whichever one is showing
  const dockable = current.id === 'session' || current.id === 'overview';
  const showDock = dockable && dock.open;
  const dockSide = layout.sidebar.side === 'left' ? 'right' : 'left';

  return (
    <div className={`app sidebar-${layout.sidebar.side}`}>
      <TitleBar
        page={current.label}
        icon={current.icon}
        onSettings={() => setShowSettings(true)}
        onLocal={() => setPage('local')}
        flowDock={dockable ? { open: dock.open, onToggle: () => setDock((d) => ({ ...d, open: !d.open })) } : undefined}
      />
      <div className="sidebar-wrap" data-flip="sidebar" style={collapsed ? undefined : { width: layout.sidebar.width }}>
        <SessionList
          sessions={sessionList}
          selected={selected}
          now={wallNow}
          follow={config?.followActive ?? true}
          onSelect={openSession}
          onFollow={(on) => void window.api.setFollow(on)}
          collapsed={collapsed}
          onCollapse={() => setCollapsed(!collapsed)}
          page={page}
          onPage={setPage}
          onHelp={() => openSetup(false)}
          activeOnly={activeOnly}
          onActiveOnly={setActiveOnly}
          badges={{ inbox: inbox?.count ?? 0 }}
          peers={peers}
        />
        {!collapsed && <SidebarResizeHandle api={layoutApi} />}
      </div>
      <div className={`page-split dock-${dockSide}`}>
        <div className="page-main">
          <ErrorBoundary key={current.id} label={current.label}>
            {current.render({
              selected,
              haveSessions: sessionList ? sessionList.length > 0 : undefined,
              openSession,
              showAgent,
              setPage,
              openSettings: () => setShowSettings(true),
              openSetup: () => openSetup(false),
              activeOnly,
              session: view
                ? {
                    view,
                    summary: sessions.find((s) => s.id === view.id),
                    now,
                    replay: replayApi,
                    hookSrv,
                    layoutApi,
                    ui,
                    loading: loadingOther ? (sessions.find((s) => s.id === selected)?.title ?? 'session') : null,
                  }
                : null,
            })}
          </ErrorBoundary>
        </div>
        {showDock && (
          <aside className="tf-dock" style={{ width: dock.width }}>
            <DockResizeHandle
              edge={dockSide === 'right' ? 'left' : 'right'}
              onDelta={(d) => setDock((cur) => ({ ...cur, width: clamp(cur.width + d, DOCK_WIDTH) }))}
            />
            <ErrorBoundary label="token flow">
              <TokenFlowPage
                docked
                currentSession={view}
                defaultScope={current.id === 'session' ? 'current' : 'all'}
                onShowAgent={showAgent}
                onClose={() => setDock((d) => ({ ...d, open: false }))}
              />
            </ErrorBoundary>
          </aside>
        )}
      </div>
      <UpdatePopup
        updates={updates}
        enabled={config?.notifyUpdates ?? true}
        autoInstall={config?.autoInstallUpdates ?? true}
        suppressed={showSettings || onboarding !== 'none'}
      />
      {toasts.length > 0 && (
        <div className="toasts" role="status">
          {toasts.map((t) => (
            <div key={t.id} className="toast" data-testid="toast">
              {t.text}
            </div>
          ))}
        </div>
      )}
      {showSettings && config && (
        <SettingsDialog
          config={config}
          hookSrv={hookSrv}
          onClose={() => setShowSettings(false)}
          onSetup={() => {
            setShowSettings(false);
            openSetup(true);
          }}
        />
      )}
      {onboarding === 'setup' && (
        <SetupWizard
          startStep={setupStart}
          onTour={() => {
            startTour();
          }}
          onClose={() => setOnboarding('none')}
          openSettings={() => {
            setOnboarding('none');
            setShowSettings(true);
          }}
        />
      )}
      {onboarding === 'tour' && <Tour onDone={finishOnboarding} />}
    </div>
  );
}
