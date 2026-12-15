import { create } from 'zustand';
import { INCIDENT_BUG_KEYS, defaultIncidentBugs, isIncidentBugKey, type IncidentBugFlags, type IncidentBugKey } from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import { publishIncidentTestState } from '../incident';

/** Keep only known flags with boolean values; anything else falls back to off. */
export function normalizeBugFlags(value: unknown): IncidentBugFlags {
  const record = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
  const flags = defaultIncidentBugs();
  for (const key of INCIDENT_BUG_KEYS) if (typeof record[key] === 'boolean') flags[key] = record[key] as boolean;
  return flags;
}

export interface BugState {
  bugs: IncidentBugFlags;
  panelOpen: boolean;
  error: string;
  setBugs: (value: unknown) => void;
  setPanelOpen: (open: boolean) => void;
  refresh: () => Promise<void>;
  setBug: (key: IncidentBugKey, enabled: boolean) => Promise<void>;
  resetAll: () => Promise<void>;
}

const BUGS_PATH = '/api/incidents/debug/bugs';

export const useBugStore = create<BugState>((set, get) => ({
  bugs: defaultIncidentBugs(),
  panelOpen: false,
  error: '',

  setBugs(value) {
    set({ bugs: normalizeBugFlags(value) });
  },

  setPanelOpen(open) {
    set({ panelOpen: open });
  },

  async refresh() {
    try {
      const response = await apiFetch<{ bugs: unknown }>(BUGS_PATH);
      set({ bugs: normalizeBugFlags(response.bugs), error: '' });
    } catch (reason) {
      set({ error: reason instanceof Error ? reason.message : 'Could not load bug switches.' });
    }
  },

  async setBug(key, enabled) {
    if (!isIncidentBugKey(key)) return;
    const previous = get().bugs;
    set({ bugs: { ...previous, [key]: enabled }, error: '' });
    try {
      const response = await apiFetch<{ bugs: unknown }>(BUGS_PATH, { method: 'POST', body: { bugs: { [key]: enabled } } });
      set({ bugs: normalizeBugFlags(response.bugs) });
    } catch (reason) {
      set({ bugs: previous, error: reason instanceof Error ? reason.message : 'Could not update the bug switch.' });
    }
  },

  async resetAll() {
    const previous = get().bugs;
    set({ bugs: defaultIncidentBugs(), error: '' });
    try {
      const response = await apiFetch<{ bugs: unknown }>(BUGS_PATH, { method: 'POST', body: { bugs: defaultIncidentBugs() } });
      set({ bugs: normalizeBugFlags(response.bugs) });
    } catch (reason) {
      set({ bugs: previous, error: reason instanceof Error ? reason.message : 'Could not reset the bug switches.' });
    }
  },
}));

function mirrorToTestHook(bugs: IncidentBugFlags): void {
  publishIncidentTestState({
    bugFlags: { ...bugs },
    activeBugs: INCIDENT_BUG_KEYS.filter((key) => bugs[key]),
  });
}

useBugStore.subscribe((state, previous) => {
  if (state.bugs !== previous.bugs) mirrorToTestHook(state.bugs);
});
mirrorToTestHook(useBugStore.getState().bugs);
