import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { DeviceInfo } from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import { useTelemetryStore } from '../store/telemetry.store';
import { TESTIDS } from '../testids';

interface CreatedIncident {
  id: string;
  ownerKey: string;
  inviteToken: string;
}

function findString(source: unknown, keys: string[]): string | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const record = source as Record<string, unknown>;
  for (const key of keys) {
    if (typeof record[key] === 'string' && record[key]) return record[key] as string;
  }
  for (const key of ['incident', 'data', 'share']) {
    const found = findString(record[key], keys);
    if (found) return found;
  }
  return undefined;
}

async function copyText(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const input = document.createElement('textarea');
  input.value = value;
  input.style.position = 'fixed';
  input.style.opacity = '0';
  document.body.append(input);
  input.select();
  document.execCommand('copy');
  input.remove();
}

export function StartIncident() {
  const devices = useTelemetryStore((state) => state.devices);
  const drones = devices.filter((device) => device.type === 'drone');
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [created, setCreated] = useState<CreatedIncident | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const toggleDrone = (id: string) => {
    setSelected((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
  };

  const createIncident = async () => {
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch<unknown>('/api/incidents', { method: 'POST', body: { droneIds: selected } });
      const id = findString(response, ['id', 'incidentId']);
      const ownerKey = findString(response, ['ownerKey', 'ownerSecret']);
      const inviteToken = findString(response, ['inviteToken']);
      if (!id || !ownerKey || !inviteToken) throw new Error('The server returned incomplete incident details.');
      setCreated({ id, ownerKey, inviteToken });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not start the incident.');
    } finally {
      setBusy(false);
    }
  };

  const joinUrl = created ? `${window.location.origin}/join/${encodeURIComponent(created.inviteToken)}` : '';
  const openIncident = () => {
    if (!created) return;
    navigate(`/incident/${encodeURIComponent(created.id)}?ownerKey=${encodeURIComponent(created.ownerKey)}`);
  };

  return (
    <>
      <button className="btn btn-primary incident-start-button" type="button" data-testid={TESTIDS.startIncident} onClick={() => setOpen(true)}>
        Start Live Incident
      </button>
      {open && (
        <div className="incident-modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setOpen(false);
        }}>
          <section className="incident-modal" role="dialog" aria-modal="true" aria-labelledby="incident-create-title" data-testid={TESTIDS.incidentCreateModal}>
            <header className="incident-modal-header">
              <div><p className="incident-kicker">FLYTBASE RESPONSE</p><h1 id="incident-create-title">Start live incident</h1></div>
              <button className="btn-ghost incident-close" aria-label="Close" type="button" onClick={() => setOpen(false)}>×</button>
            </header>
            {!created ? (
              <>
                <p className="incident-modal-copy">Choose the drones that should appear in this incident.</p>
                <div className="incident-drone-options">
                  {drones.map((drone: DeviceInfo) => (
                    <label className="incident-drone-option" key={drone.id} data-testid={TESTIDS.incidentDrone(drone.id)}>
                      <input type="checkbox" checked={selected.includes(drone.id)} onChange={() => toggleDrone(drone.id)} />
                      <span className="incident-check" aria-hidden="true">{selected.includes(drone.id) ? '✓' : ''}</span>
                      <span><strong>{drone.name}</strong><small>{drone.id}</small></span>
                    </label>
                  ))}
                  {drones.length === 0 && <p className="muted">No drones are currently available.</p>}
                </div>
                {error && <p className="incident-error" role="alert">{error}</p>}
                <footer className="incident-modal-actions">
                  <span className="muted">{selected.length} selected</span>
                  <button className="btn btn-primary" type="button" data-testid={TESTIDS.incidentCreate} disabled={!selected.length || busy} onClick={() => void createIncident()}>
                    {busy ? 'Starting…' : 'Create incident'}
                  </button>
                </footer>
              </>
            ) : (
              <div className="incident-created">
                <p className="incident-created-mark" aria-hidden="true">✓</p>
                <h2>Incident is live</h2>
                <p className="muted">Share this private link with responders.</p>
                <div className="incident-link-row">
                  <input aria-label="Shareable incident link" readOnly value={joinUrl} data-testid={TESTIDS.incidentJoinLink} />
                  <button className="btn" type="button" onClick={() => void copyText(joinUrl).then(() => setCopied(true)).catch(() => setError('Could not copy the link.'))}>
                    {copied ? 'Copied' : 'Copy link'}
                  </button>
                </div>
                {error && <p className="incident-error" role="alert">{error}</p>}
                <button className="btn btn-primary incident-open-button" type="button" data-testid={TESTIDS.incidentOpen} onClick={openIncident}>Open incident</button>
              </div>
            )}
          </section>
        </div>
      )}
    </>
  );
}