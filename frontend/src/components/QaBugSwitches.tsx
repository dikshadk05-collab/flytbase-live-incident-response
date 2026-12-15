import { useEffect } from 'react';
import { INCIDENT_BUG_KEYS, type IncidentBugKey } from '@cockpit/protocol';
import { useBugStore } from '../store/bugs.store';
import { TESTIDS } from '../testids';

const BUG_INFO: Record<IncidentBugKey, string> = {
  BUG_DUPLICATE_JOIN: 'Re-submitting a join link creates a duplicate participant.',
  BUG_FROZEN_VIDEO_LIVE: 'Frozen or stalled drone video keeps showing Live.',
  BUG_MARKER_SYNC_DROP: 'New markers are not broadcast to other participants.',
  BUG_CLOSED_ACCESS_LEAK: 'Closed incidents keep guest sockets and accept new joins.',
  BUG_STALE_TELEMETRY_MASK: 'Stale telemetry (> 10 s) keeps showing Live.',
};

/**
 * Collapsible "QA Bug Switches" panel. The toggle button lives in the top bar;
 * `?debug=1` opens the panel on load.
 */
export function QaBugSwitches() {
  const bugs = useBugStore((state) => state.bugs);
  const panelOpen = useBugStore((state) => state.panelOpen);
  const error = useBugStore((state) => state.error);
  const setPanelOpen = useBugStore((state) => state.setPanelOpen);
  const setBug = useBugStore((state) => state.setBug);
  const resetAll = useBugStore((state) => state.resetAll);
  const refresh = useBugStore((state) => state.refresh);
  const activeCount = INCIDENT_BUG_KEYS.filter((key) => bugs[key]).length;

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('debug') === '1') setPanelOpen(true);
    void refresh();
  }, [refresh, setPanelOpen]);

  return (
    <div className="qa-bugs">
      <button
        type="button"
        className={`qa-bugs-toggle ${activeCount > 0 ? 'has-active' : ''}`}
        aria-expanded={panelOpen}
        aria-controls="qa-bug-panel"
        data-testid={TESTIDS.bugPanelToggle}
        onClick={() => setPanelOpen(!panelOpen)}
      >
        QA Bugs{activeCount > 0 && <span className="qa-bugs-count">{activeCount}</span>}
      </button>
      {panelOpen && (
        <section id="qa-bug-panel" className="qa-bugs-panel" aria-label="QA Bug Switches" data-testid={TESTIDS.bugPanel}>
          <header>
            <h2>QA Bug Switches</h2>
            <button type="button" className="qa-bugs-close" aria-label="Collapse QA Bug Switches" onClick={() => setPanelOpen(false)}>×</button>
          </header>
          <ul>
            {INCIDENT_BUG_KEYS.map((key) => (
              <li key={key}>
                <label>
                  <input
                    type="checkbox"
                    role="switch"
                    checked={bugs[key]}
                    onChange={(event) => void setBug(key, event.target.checked)}
                    data-testid={TESTIDS.bugToggle(key)}
                  />
                  <span className="qa-bug-copy"><strong>{key}</strong><small>{BUG_INFO[key]}</small></span>
                </label>
              </li>
            ))}
          </ul>
          {error && <p className="incident-error" role="alert">{error}</p>}
          <footer>
            <button type="button" className="btn" data-testid={TESTIDS.bugReset} onClick={() => void resetAll()}>Reset All Bugs</button>
          </footer>
        </section>
      )}
    </div>
  );
}
