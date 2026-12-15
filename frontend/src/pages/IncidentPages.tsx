import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { INCIDENT_PARTICIPANT_ROLES } from '@cockpit/protocol';
import type { DeviceInfo, IncidentEvent, IncidentFreshnessSnapshot, IncidentIntegrity, IncidentParticipantRole, IncidentTelemetry, TelemetryAttribute } from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import { config } from '../config';
import { connectIncidentSocket, normalizeIncident, publishIncidentTestState, type IncidentParticipant, type IncidentSnapshot, type IncidentSocketConnection } from '../incident';
import { IncidentWorkspace } from '../components/IncidentWorkspace';
import { useTelemetryStore } from '../store/telemetry.store';
import { TESTIDS } from '../testids';
import { QaBugSwitches } from '../components/QaBugSwitches';
import { useBugStore } from '../store/bugs.store';
import { toEffectiveFreshness } from '../incidentView';

const ROLE_LABELS: Record<IncidentParticipantRole, string> = {
  incident_commander: 'Incident Commander',
  fire: 'Fire',
  police: 'Police',
  medical: 'Medical',
  utility: 'Utility',
  observer: 'Observer',
};
const ROLE_OPTIONS = INCIDENT_PARTICIPANT_ROLES.map((value) => ({ value, label: ROLE_LABELS[value] }));

function responseString(source: unknown, keys: string[]): string | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const record = source as Record<string, unknown>;
  for (const key of keys) if (typeof record[key] === 'string' && record[key]) return record[key] as string;
  for (const key of ['incident', 'data']) {
    const nested = responseString(record[key], keys);
    if (nested) return nested;
  }
  return undefined;
}

export function JoinIncidentPage() {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [role, setRole] = useState<IncidentParticipantRole>('observer');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const join = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch<unknown>(`/api/incidents/join/${encodeURIComponent(token)}`, {
        method: 'POST',
        body: { name: name.trim(), role },
      });
      const incidentId = responseString(response, ['incidentId', 'id']);
      const sessionSecret = responseString(response, ['sessionSecret']);
      const participantId = responseString(response, ['participantId']);
      if (!incidentId || !sessionSecret || !participantId) throw new Error('The server returned incomplete join details.');
      sessionStorage.setItem('sessionSecret', sessionSecret);
      sessionStorage.setItem('participantId', participantId);
      navigate(`/incident/${encodeURIComponent(incidentId)}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not join this incident.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="incident-join-page">
      <div className="qa-bugs-floating"><QaBugSwitches /></div>
      <form className="incident-join-form" onSubmit={(event) => void join(event)}>
        <p className="incident-kicker">FLYTBASE RESPONSE</p>
        <h1>Join live incident</h1>
        <p className="muted">Enter your name and response role to continue.</p>
        <label className="incident-field">
          <span>Name</span>
          <input autoComplete="name" required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} data-testid={TESTIDS.joinName} />
        </label>
        <label className="incident-field">
          <span>Role</span>
          <select value={role} onChange={(event) => setRole(event.target.value as IncidentParticipantRole)} data-testid={TESTIDS.joinRole}>
            {ROLE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        {error && <p className="incident-error" role="alert">{error}</p>}
        <button className="btn btn-primary incident-join-submit" type="submit" disabled={busy} data-testid={TESTIDS.joinSubmit}>
          {busy ? 'Joining…' : 'Join incident'}
        </button>
      </form>
    </main>
  );
}

function timestampValue(value: string | number | undefined): number {
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  const parsed = value ? Date.parse(value) : Date.now();
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function formatElapsed(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return [hours, minutes, seconds].map((value) => String(value).padStart(2, '0')).join(':');
}

function mergeParticipants(current: IncidentParticipant[], incoming: IncidentParticipant[]): IncidentParticipant[] {
  const participants = new Map(current.map((participant) => [participant.id, participant]));
  for (const participant of incoming) participants.set(participant.id, participant);
  return [...participants.values()];
}

export function IncidentPage() {
  const { id = '' } = useParams();
  const [searchParams] = useSearchParams();
  const ownerKey = searchParams.get('ownerKey') ?? '';
  const navigate = useNavigate();
  const devices = useTelemetryStore((state) => state.devices);
  const setDevices = useTelemetryStore((state) => state.setDevices);
  const [incident, setIncident] = useState<IncidentSnapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [connection, setConnection] = useState<IncidentSocketConnection | null>(null);
  const [rawFreshness, setFreshness] = useState<IncidentFreshnessSnapshot>({ telemetry: [], video: [], participants: [] });
  const [dynamicTelemetry, setDynamicTelemetry] = useState<IncidentTelemetry[]>([]);
  const [timelineEvents, setTimelineEvents] = useState<IncidentEvent[]>([]);
  const [timelineIntegrity, setTimelineIntegrity] = useState<IncidentIntegrity | null>(null);
  const [elapsed, setElapsed] = useState('00:00:00');
  const [error, setError] = useState('');
  const [closing, setClosing] = useState(false);
  const droneIds = incident?.droneIds ?? [];
  const incidentDevices = useMemo(() => devices.filter((device) => droneIds.includes(device.id)), [devices, droneIds]);
  const freshness = useMemo(() => toEffectiveFreshness(rawFreshness, connected), [rawFreshness, connected]);
  const videoLiveness = useMemo(() => Object.fromEntries(freshness.video.map((stream) => [stream.deviceId, stream.state])), [freshness]);

  useEffect(() => {
    void apiFetch<{ devices: DeviceInfo[] }>('/api/devices')
      .then((response) => setDevices(response.devices))
      .catch(() => undefined);
  }, [setDevices]);

  useEffect(() => {
    if (!id) return;
    const participantId = sessionStorage.getItem('participantId') ?? '';
    const sessionSecret = sessionStorage.getItem('sessionSecret') ?? '';
    const credentials: Record<string, string> = { incidentId: id };
    if (ownerKey) credentials.ownerKey = ownerKey;
    if (participantId) credentials.participantId = participantId;
    if (sessionSecret) credentials.sessionSecret = sessionSecret;

    const updateSnapshot = (value: unknown) => {
      const next = normalizeIncident(value, id);
      if (!next) return;
      setIncident((current) => ({
        ...next,
        participants: next.participants.length ? next.participants : current?.participants ?? [],
        droneIds: next.droneIds.length ? next.droneIds : current?.droneIds ?? [],
      }));
      setError('');
      if (typeof next.lastSeq === 'number') {
        try {
          sessionStorage.setItem(`incident:${id}:lastSeq`, String(next.lastSeq));
        } catch {
          // A full replay remains valid when session storage is unavailable.
        }
      }
    };
    const onEvent = (event: string, payload: unknown) => {
      const record = payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : null;
      if (event === 'incident:snapshot') {
        updateSnapshot(payload);
        return;
      }
      if (event === 'incident:bugs' && record) {
        useBugStore.getState().setBugs(payload);
        return;
      }
      if (event === 'incident:freshness' && record) {
        setFreshness(payload as IncidentFreshnessSnapshot);
        return;
      }
      if (event === 'incident:telemetry:snapshot' && Array.isArray(payload)) {
        setDynamicTelemetry(payload as IncidentTelemetry[]);
        return;
      }
      if (event === 'incident:integrity' && record) {
        setTimelineIntegrity(payload as IncidentIntegrity);
        return;
      }
      if (event === 'incident:telemetry' && record && typeof record.deviceId === 'string' && typeof record.attribute === 'string') {
        useTelemetryStore.getState().applyPayload(record.deviceId, record.attribute as TelemetryAttribute, record.payload);
        setDynamicTelemetry((current) => [
          ...current.filter((item) => item.deviceId !== record.deviceId || item.attribute !== record.attribute),
          payload as IncidentTelemetry,
        ]);
        return;
      }
      if (event === 'incident:event' && record && typeof record.type === 'string') {
        const seq = typeof record.seq === 'number' ? record.seq : 0;
        let isNewEvent = true;
        try {
          const key = `incident:${id}:lastSeq`;
          const lastSeq = Number(sessionStorage.getItem(key) ?? 0);
          isNewEvent = seq > lastSeq;
          if (isNewEvent) sessionStorage.setItem(key, String(seq));
        } catch {
          // Event application does not depend on session storage.
        }
        if (!isNewEvent) return;
        const receivedEvent = payload as IncidentEvent;
        setTimelineEvents((current) => current.some((item) => item.seq === receivedEvent.seq)
          ? current
          : [...current, receivedEvent].sort((left, right) => left.seq - right.seq));
        const eventPayload = record.payload !== null && typeof record.payload === 'object'
          ? record.payload as Record<string, unknown>
          : {};
        if (record.type === 'incident_closed') {
          setTimelineIntegrity((current) => current ? {
            ...current,
            headHash: typeof record.hash === 'string' ? record.hash : current.headHash,
            sealed: true,
          } : current);
        }
        setIncident((current) => {
          if (!current) return current;
          if (record.type === 'participant_joined') {
            const normalized = normalizeIncident({ id, participants: [eventPayload] }, id);
            return normalized ? { ...current, participants: mergeParticipants(current.participants, normalized.participants) } : current;
          }
          if (record.type === 'participant_connected' || record.type === 'participant_disconnected') {
            const participantId = typeof eventPayload.participantId === 'string' ? eventPayload.participantId : '';
            return { ...current, participants: current.participants.map((participant) => participant.id === participantId
              ? { ...participant, connected: record.type === 'participant_connected' }
              : participant) };
          }
          if (record.type === 'marker_created' || record.type === 'marker_updated') {
            const marker = eventPayload.marker as IncidentSnapshot['markers'][number] | undefined;
            if (!marker) return current;
            const markers = current.markers.filter((entry) => entry.id !== marker.id);
            return { ...current, markers: [...markers, marker] };
          }
          if (record.type === 'marker_deleted') {
            const markerId = typeof eventPayload.markerId === 'string' ? eventPayload.markerId : '';
            return { ...current, markers: current.markers.filter((marker) => marker.id !== markerId) };
          }
          if (record.type === 'chat_message') {
            const message = eventPayload.message as IncidentSnapshot['messages'][number] | undefined;
            if (!message || current.messages.some((entry) => entry.id === message.id)) return current;
            return { ...current, messages: [...current.messages, message] };
          }
          if (record.type === 'field_update_created') {
            const update = eventPayload.update as IncidentSnapshot['fieldUpdates'][number] | undefined;
            if (!update || current.fieldUpdates.some((entry) => entry.id === update.id)) return current;
            return { ...current, fieldUpdates: [...current.fieldUpdates, update] };
          }
          if (record.type === 'incident_closed') {
            return { ...current, status: 'CLOSED', closedAt: current.closedAt ?? (typeof eventPayload.closedAt === 'string' ? eventPayload.closedAt : new Date().toISOString()) };
          }
          return current;
        });
        return;
      }
      if (event === 'incident:participants' && (Array.isArray(payload) || Array.isArray(record?.participants))) {
        const list = Array.isArray(payload) ? payload : Array.isArray(record?.participants) ? record.participants : [];
        const normalized = normalizeIncident({ id, participants: list }, id);
        if (normalized) setIncident((current) => current ? { ...current, participants: mergeParticipants(current.participants, normalized.participants) } : current);
        return;
      }
      if (event === 'participant:connected' || event === 'participant:disconnected') {
        const participant = record?.participant && typeof record.participant === 'object' ? record.participant as Record<string, unknown> : record;
        const participantIdValue = typeof participant?.id === 'string' ? participant.id : typeof participant?.participantId === 'string' ? participant.participantId : '';
        if (!participantIdValue) return;
        const isConnected = event === 'participant:connected';
        setIncident((current) => current ? {
          ...current,
          participants: current.participants.map((entry) => entry.id === participantIdValue ? { ...entry, connected: isConnected } : entry),
        } : current);
        return;
      }
      if (event === 'participant:locations' && Array.isArray(payload)) {
        setIncident((current) => current ? { ...current, locations: payload as IncidentSnapshot['locations'] } : current);
        return;
      }
      if (event === 'participant:location' && record && typeof record.participantId === 'string') {
        setIncident((current) => current ? {
          ...current,
          locations: [...current.locations.filter((location) => location.participantId !== record.participantId), payload as IncidentSnapshot['locations'][number]],
        } : current);
        return;
      }
      if (event === 'participant:location:removed' && typeof record?.participantId === 'string') {
        setIncident((current) => current ? { ...current, locations: current.locations.filter((location) => location.participantId !== record.participantId) } : current);
        return;
      }
      if (event === 'incident:closed') {
        setIncident((current) => current ? { ...current, status: 'CLOSED', closedAt: current.closedAt ?? new Date().toISOString() } : current);
      }
    };

    const headers: Record<string, string> = {};
    if (ownerKey) headers['x-incident-owner-key'] = ownerKey;
    if (participantId) headers['x-incident-participant-id'] = participantId;
    if (sessionSecret) {
      headers['x-incident-session-secret'] = sessionSecret;
      headers.authorization = `Bearer ${sessionSecret}`;
    }
    let disposed = false;
    let disconnect: () => void = () => undefined;
    const connect = () => {
      if (!disposed) {
        const activeConnection = connectIncidentSocket(credentials, onEvent, setConnected);
        setConnection(activeConnection);
        disconnect = activeConnection.disconnect;
      }
    };
    void apiFetch<unknown>(`/api/incidents/${encodeURIComponent(id)}`, { headers })
      .then((response) => {
        updateSnapshot(response);
        const responseRecord = response !== null && typeof response === 'object' ? response as Record<string, unknown> : {};
        if (Array.isArray(responseRecord.events)) setTimelineEvents(responseRecord.events as IncidentEvent[]);
        if (Array.isArray(responseRecord.telemetry)) setDynamicTelemetry(responseRecord.telemetry as IncidentTelemetry[]);
        if (responseRecord.freshness && typeof responseRecord.freshness === 'object') setFreshness(responseRecord.freshness as IncidentFreshnessSnapshot);
        if (responseRecord.integrity && typeof responseRecord.integrity === 'object') setTimelineIntegrity(responseRecord.integrity as IncidentIntegrity);
        connect();
      })
      .catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : 'Could not load incident details.');
        connect();
      });

    publishIncidentTestState({ incidentId: id });
    return () => {
      disposed = true;
      disconnect();
      setConnection(null);
    };
  }, [id, ownerKey]);

  useEffect(() => {
    if (!incident) return;
    publishIncidentTestState({
      incidentId: incident.id,
      status: incident.status,
      participantCount: incident.participants.length,
      participants: incident.participants,
      markers: incident.markers,
      locations: incident.locations,
      messages: incident.messages,
      fieldUpdates: incident.fieldUpdates,
      freshness,
      videoLiveness,
      telemetryFreshness: Object.fromEntries(freshness.telemetry.map((stream) => [`${stream.deviceId}/${stream.attribute}`, stream.state])),
      participantFreshness: Object.fromEntries(freshness.participants.map((participant) => [participant.participantId, participant.state])),
      dynamicTelemetry,
      droneWarnings: timelineEvents.filter((event) => event.type === 'drone_warning'),
      timelineEvents,
      timelineIntegrity,
    });
  }, [incident, freshness, videoLiveness, dynamicTelemetry, timelineEvents, timelineIntegrity]);

  useEffect(() => {
    publishIncidentTestState({ socketConnected: connected });
    const updateElapsed = () => {
      if (!incident) return;
      const start = timestampValue(incident.startedAt ?? incident.createdAt);
      const end = incident.status.toLowerCase() === 'closed' ? timestampValue(incident.closedAt) : Date.now();
      setElapsed(formatElapsed(end - start));
    };
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(timer);
  }, [connected, incident]);

  const closeIncident = async () => {
    setClosing(true);
    setError('');
    try {
      const response = await apiFetch<{ integrity?: IncidentIntegrity; incident?: IncidentSnapshot }>(`/api/incidents/${encodeURIComponent(id)}/close`, {
        method: 'POST',
        body: { ownerKey },
        headers: { 'x-incident-owner-key': ownerKey },
      });
      if (response.integrity) setTimelineIntegrity(response.integrity);
      setIncident((current) => current ? {
        ...current,
        status: 'CLOSED',
        closedAt: response.incident?.closedAt ?? current.closedAt ?? new Date().toISOString(),
      } : current);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not end the incident.');
    } finally {
      setClosing(false);
    }
  };

  const isClosed = incident?.status.toLowerCase() === 'closed';
  const isOwner = Boolean(ownerKey);

  return (
    <main className="incident-page">
      <header className="incident-page-header" data-testid={TESTIDS.incidentHeader}>
        <div className="incident-header-main">
          <button type="button" className="incident-back" aria-label="Back to cockpit" onClick={() => navigate('/')}>←</button>
          <div>
            <p className="incident-kicker">FLYTBASE RESPONSE / INCIDENT</p>
            <h1>{incident?.name ?? `Incident ${id}`}</h1>
          </div>
        </div>
        <div className="incident-header-meta">
          <span className={`incident-status ${isClosed ? 'closed' : 'active'}`} data-testid={TESTIDS.incidentStatus}>
            <span className="incident-status-dot" />{isClosed ? 'CLOSED – READ ONLY' : 'ACTIVE'}
          </span>
          <span className="incident-elapsed" data-testid={TESTIDS.incidentElapsed}><span>ELAPSED</span>{elapsed}</span>
          <QaBugSwitches />
          {isOwner && !isClosed && <button className="btn btn-danger" type="button" disabled={closing} onClick={() => void closeIncident()} data-testid={TESTIDS.incidentEnd}>{closing ? 'Ending…' : 'End Incident'}</button>}
        </div>
      </header>
      {error && <p className="incident-page-error" role="alert">{error}</p>}
      {incident ? (
        <IncidentWorkspace
          incident={incident}
          devices={incidentDevices}
          actorId={ownerKey ? incident.ownerParticipantId : sessionStorage.getItem('participantId') ?? ''}
          connection={connection}
          connected={connected}
          readOnly={isClosed}
          freshness={freshness}
          dynamicTelemetry={dynamicTelemetry}
          timelineEvents={timelineEvents}
          timelineIntegrity={timelineIntegrity}
        />
      ) : <main className="incident-loading">Loading incident picture…</main>}
    </main>
  );
}