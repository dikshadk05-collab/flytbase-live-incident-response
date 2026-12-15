import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import type {
  IncidentChatChannel,
  IncidentChatMessage,
  IncidentCoordinate,
  IncidentFieldUpdateStatus,
  IncidentFreshness,
  IncidentFreshnessSnapshot,
  IncidentIntegrity,
  IncidentEvent,
  IncidentTelemetry,
  IncidentMapMarker,
  IncidentMarkerCategory,
  IncidentMarkerShape,
  IncidentParticipantRole,
  IncidentSnapshot,
} from '@cockpit/protocol';
import { INCIDENT_MARKER_CATEGORIES, INCIDENT_PARTICIPANT_ROLES } from '@cockpit/protocol';
import type { DeviceInfo } from '@cockpit/protocol';
import type { IncidentSocketConnection } from '../incident';
import { useTelemetryStore } from '../store/telemetry.store';
import { TESTIDS } from '../testids';
import { IncidentVideoFeed } from './IncidentVideoFeed';
import { WARNING_BANNER_WINDOW_MS, droneWarningFrom, timelineLabel } from '../incidentView';
import { flattenTelemetry } from '../telemetryFields';

const CesiumMap = lazy(() => import('./CesiumMap').then((module) => ({ default: module.CesiumMap })));

const ROLE_LABELS: Record<IncidentParticipantRole, string> = {
  incident_commander: 'Incident Commander',
  fire: 'Fire',
  police: 'Police',
  medical: 'Medical',
  utility: 'Utility',
  observer: 'Observer',
};

const FIELD_STATUSES: Array<{ value: IncidentFieldUpdateStatus; label: string }> = [
  { value: 'update', label: 'Situation update' },
  { value: 'need_assistance', label: 'Need assistance' },
  { value: 'hazard', label: 'Hazard identified' },
  { value: 'resolved', label: 'Resolved' },
];

type ShapeKind = IncidentMarkerShape['kind'];
type ChatTab = 'broadcast' | 'role' | 'direct';
type DrawerTab = 'chat' | 'updates' | 'timeline';
type Placement = { kind: ShapeKind; points: IncidentCoordinate[] } | null;

let eventSequence = 0;

function clientEventId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `evt-${Date.now()}-${++eventSequence}`;
}

function messageMatches(message: IncidentChatMessage, tab: ChatTab, role: IncidentParticipantRole, peerId: string, actorId: string): boolean {
  if (tab === 'broadcast') return message.channel.type === 'broadcast';
  if (tab === 'role') return message.channel.type === 'role' && message.channel.role === role;
  return message.channel.type === 'direct' && (message.senderId === peerId || message.channel.participantId === peerId)
    && (message.senderId === actorId || message.channel.participantId === actorId);
}

function formatTime(value: string): string {
  return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export interface IncidentWorkspaceProps {
  incident: IncidentSnapshot;
  devices: DeviceInfo[];
  actorId: string;
  connection: IncidentSocketConnection | null;
  connected: boolean;
  readOnly: boolean;
  freshness: IncidentFreshnessSnapshot;
  dynamicTelemetry: IncidentTelemetry[];
  timelineEvents: IncidentEvent[];
  timelineIntegrity: IncidentIntegrity | null;
}

export function IncidentWorkspace({ incident, devices, actorId, connection, connected, readOnly, freshness, dynamicTelemetry, timelineEvents, timelineIntegrity }: IncidentWorkspaceProps) {
  const telemetry = useTelemetryStore((state) => state.data);
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>(readOnly ? 'timeline' : 'chat');
  const [chatTab, setChatTab] = useState<ChatTab>('broadcast');
  const [roleTarget, setRoleTarget] = useState<IncidentParticipantRole>('fire');
  const [directTarget, setDirectTarget] = useState('');
  const [messageText, setMessageText] = useState('');
  const [fieldText, setFieldText] = useState('');
  const [fieldStatus, setFieldStatus] = useState<IncidentFieldUpdateStatus>('update');
  const [fieldMarkerId, setFieldMarkerId] = useState('');
  const [attachment, setAttachment] = useState<IncidentFieldUpdateAttachment | null>(null);
  const [placement, setPlacement] = useState<Placement>(null);
  const [shapeKind, setShapeKind] = useState<ShapeKind>('pin');
  const [markerLabel, setMarkerLabel] = useState('');
  const [markerCategory, setMarkerCategory] = useState<IncidentMarkerCategory>('Hazard');
  const [circleRadius, setCircleRadius] = useState(100);
  const [editingMarkerId, setEditingMarkerId] = useState<string | null>(null);
  const [locationSharing, setLocationSharing] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [error, setError] = useState('');
  const watchIdRef = useRef<number | null>(null);
  const simulationRef = useRef<number | null>(null);
  const lastLocationSentRef = useRef(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const positions = devices.flatMap((device) => {
    const position = telemetry[device.id]?.global_position?.position;
    return position ? [{ latitude: position.latitude, longitude: position.longitude }] : [];
  });
  const center = useMemo<IncidentCoordinate>(() => {
    if (positions.length) {
      return positions.reduce((sum, point) => ({
        latitude: sum.latitude + point.latitude / positions.length,
        longitude: sum.longitude + point.longitude / positions.length,
      }), { latitude: 0, longitude: 0 });
    }
    if (incident.locations.length) return { latitude: incident.locations[0].latitude, longitude: incident.locations[0].longitude };
    return { latitude: 37.7749, longitude: -122.4194 };
  }, [positions.map((point) => `${point.latitude}:${point.longitude}`).join('|'), incident.locations]);

  const activeParticipants = incident.participants.filter((participant) => participant.id !== actorId);
  const selectedDirect = activeParticipants.some((participant) => participant.id === directTarget)
    ? directTarget
    : activeParticipants[0]?.id ?? '';
  const visibleMessages = incident.messages.filter((message) => messageMatches(message, chatTab, roleTarget, selectedDirect, actorId));
  const videoFreshnessByDevice = new Map(freshness.video.map((item) => [item.deviceId, item.state]));
  const participantFreshnessById = new Map(freshness.participants.map((item) => [item.participantId, item.state]));
  const incidentTelemetry = dynamicTelemetry.filter((item) => incident.droneIds.includes(item.deviceId));
  const timeline = [...timelineEvents].sort((left, right) => left.seq - right.seq);
  const droneWarnings = timeline.flatMap((event) => {
    const warning = droneWarningFrom(event);
    return warning ? [warning] : [];
  });
  const bannerWarnings = readOnly ? [] : droneWarnings.filter((warning) => now - Date.parse(warning.ts) <= WARNING_BANNER_WINDOW_MS).slice(-3).reverse();
  const warningHistory = droneWarnings.slice(-5).reverse();
  const droneName = (deviceId: string) => devices.find((device) => device.id === deviceId)?.name ?? deviceId;
  const integrityState = !timelineIntegrity ? 'unavailable' : timelineIntegrity.verified ? 'verified' : 'broken';
  const integrityLabel = integrityState === 'verified' ? 'Hash chain verified' : integrityState === 'broken' ? 'Hash chain broken' : 'Verification unavailable';
  const integrityClass = integrityState === 'verified' ? 'freshness-live' : integrityState === 'broken' ? 'freshness-stale' : 'freshness-unavailable';
  const videoSources = incident.droneIds.map((deviceId) => {
    const sample = incidentTelemetry.find((item) => item.deviceId === deviceId && item.attribute === 'video');
    const payload = sample?.payload !== null && typeof sample?.payload === 'object' ? sample.payload as Record<string, unknown> : null;
    return {
      deviceId,
      name: devices.find((device) => device.id === deviceId)?.name ?? deviceId,
      url: payload?.enabled === true && typeof payload.url === 'string' ? payload.url : null,
      freshness: videoFreshnessByDevice.get(deviceId) ?? 'Unavailable' as IncidentFreshness,
    };
  });

  const send = async (event: string, payload: unknown) => {
    if (readOnly || !connection) return null;
    const response = await connection.send(event, payload);
    if (!response.ok) setError(response.error ?? 'Could not send this update.');
    else setError('');
    return response.ok ? response : null;
  };

  const reportVideoLiveness = (deviceId: string, status: 'playing' | 'stalled' | 'disconnected' | 'unavailable', frameTime: number) => {
    if (connection && !readOnly) void connection.send('video:liveness', { deviceId, status, frameTime });
  };

  const handleMapPosition = (point: IncidentCoordinate) => {
    if (!placement) return;
    setPlacement((current) => {
      if (!current) return current;
      return { ...current, points: current.kind === 'polygon' ? [...current.points, point] : [point] };
    });
  };

  const beginPlacement = (kind: ShapeKind) => {
    setShapeKind(kind);
    setPlacement({ kind, points: [] });
  };

  const markerShape = (): IncidentMarkerShape | null => {
    if (!placement) return null;
    if (placement.kind === 'pin' && placement.points[0]) return { kind: 'pin', position: placement.points[0] };
    if (placement.kind === 'circle' && placement.points[0]) return { kind: 'circle', center: placement.points[0], radiusMeters: circleRadius };
    if (placement.kind === 'polygon' && placement.points.length >= 3) return { kind: 'polygon', points: placement.points };
    return null;
  };

  const saveMarker = async () => {
    const shape = markerShape();
    if (!shape || !markerLabel.trim()) return;
    const marker = { label: markerLabel.trim(), category: markerCategory, shape };
    const payload = { clientEventId: clientEventId(), marker };
    const event = editingMarkerId ? 'marker:update' : 'marker:create';
    const body = editingMarkerId ? { ...payload, markerId: editingMarkerId } : payload;
    const response = await send(event, body);
    if (response) {
      setPlacement(null);
      setEditingMarkerId(null);
      setMarkerLabel('');
    }
  };

  const editMarker = (marker: IncidentMapMarker) => {
    setMarkerLabel(marker.label);
    setMarkerCategory(marker.category);
    setShapeKind(marker.shape.kind);
    if (marker.shape.kind === 'pin') setPlacement({ kind: 'pin', points: [marker.shape.position] });
    else if (marker.shape.kind === 'circle') {
      setCircleRadius(marker.shape.radiusMeters);
      setPlacement({ kind: 'circle', points: [marker.shape.center] });
    } else setPlacement({ kind: 'polygon', points: marker.shape.points });
    setEditingMarkerId(marker.id);
  };

  const deleteMarker = async (markerId: string) => {
    await send('marker:delete', { clientEventId: clientEventId(), markerId });
  };

  const sendMessage = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!messageText.trim()) return;
    let channel: IncidentChatChannel = { type: 'broadcast' };
    if (chatTab === 'role') channel = { type: 'role', role: roleTarget };
    if (chatTab === 'direct' && selectedDirect) channel = { type: 'direct', participantId: selectedDirect };
    const response = await send('chat:send', { clientEventId: clientEventId(), channel, text: messageText });
    if (response) setMessageText('');
  };

  const sendFieldUpdate = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fieldText.trim()) return;
    const update = {
      status: fieldStatus,
      text: fieldText.trim(),
      markerId: fieldMarkerId || undefined,
      location: incident.locations.find((location) => location.participantId === actorId)
        ? { latitude: incident.locations.find((location) => location.participantId === actorId)!.latitude, longitude: incident.locations.find((location) => location.participantId === actorId)!.longitude }
        : undefined,
      attachment: attachment ?? undefined,
    };
    const response = await send('field-update:create', { clientEventId: clientEventId(), update });
    if (response) {
      setFieldText('');
      setAttachment(null);
    }
  };

  const uploadAttachment = (file?: File) => {
    if (!file) return;
    if (!file.type.startsWith('image/') || file.size > 650_000) {
      setError('Choose an image smaller than 650 KB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') setAttachment({ name: file.name, mimeType: file.type, dataUrl: reader.result });
    };
    reader.onerror = () => setError('Could not read that image.');
    reader.readAsDataURL(file);
  };

  const sendLocation = (latitude: number, longitude: number, accuracy?: number, simulated = false) => {
    const now = Date.now();
    if (now - lastLocationSentRef.current < 1000) return;
    lastLocationSentRef.current = now;
    void send('participant:location:update', { latitude, longitude, accuracy, simulated });
  };

  const toggleLocationSharing = () => {
    if (watchIdRef.current !== null) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
      setLocationSharing(false);
      return;
    }
    if (!navigator.geolocation) {
      setError('Location sharing is not available in this browser. Use simulated movement instead.');
      return;
    }
    watchIdRef.current = navigator.geolocation.watchPosition(
      (position) => sendLocation(position.coords.latitude, position.coords.longitude, position.coords.accuracy),
      () => setError('Location permission was denied. Use simulated movement instead.'),
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 10000 },
    );
    setLocationSharing(true);
    setError('');
  };

  const toggleSimulation = () => {
    if (simulationRef.current !== null) {
      window.clearInterval(simulationRef.current);
      simulationRef.current = null;
      setSimulating(false);
      return;
    }
    let phase = 0;
    const move = () => {
      phase += Math.PI / 8;
      const radius = 130;
      const latitude = center.latitude + (Math.sin(phase) * radius) / 111_320;
      const longitude = center.longitude + (Math.cos(phase) * radius) / (111_320 * Math.max(0.1, Math.cos((center.latitude * Math.PI) / 180)));
      sendLocation(latitude, longitude, 8, true);
    };
    move();
    simulationRef.current = window.setInterval(move, 1200);
    setSimulating(true);
    setError('');
  };

  useEffect(() => () => {
    if (watchIdRef.current !== null && navigator.geolocation) navigator.geolocation.clearWatch(watchIdRef.current);
    if (simulationRef.current !== null) window.clearInterval(simulationRef.current);
  }, []);

  useEffect(() => {
    if (!readOnly) return;
    if (watchIdRef.current !== null && navigator.geolocation) navigator.geolocation.clearWatch(watchIdRef.current);
    watchIdRef.current = null;
    if (simulationRef.current !== null) window.clearInterval(simulationRef.current);
    simulationRef.current = null;
    setLocationSharing(false);
    setSimulating(false);
  }, [readOnly]);

  return (
    <section className={`incident-workspace ${drawerOpen ? 'drawer-open' : 'drawer-collapsed'}`}>
      <aside className="incident-sidebar">
        <section className="incident-people-section">
          <div className="incident-section-heading"><h2>Responders</h2><span className="incident-count">{incident.participants.length}</span></div>
          <p className="incident-live-indicator"><span className={connected ? 'connected' : ''} />{connected ? 'Incident channel connected' : 'Connecting to incident channel'}</p>
          <ul className="incident-participant-list">
            {incident.participants.map((participant) => (
              <li key={participant.id} data-testid={TESTIDS.incidentParticipant(participant.id)}>
                <span className="incident-avatar">{participant.name.trim().slice(0, 1).toUpperCase() || '?'}</span>
                <span className="incident-person"><strong>{participant.name}</strong><small>{ROLE_LABELS[participant.role]}</small></span>
                <span className={`incident-freshness-badge freshness-${(participantFreshnessById.get(participant.id) ?? 'Unavailable').toLowerCase()}`} data-testid={TESTIDS.participantFreshness(participant.id)} data-freshness={participantFreshnessById.get(participant.id) ?? 'Unavailable'}>
                  {participantFreshnessById.get(participant.id) ?? 'Unavailable'}
                </span>
              </li>
            ))}
          </ul>
        </section>
        <section className="incident-drone-section">
          <div className="incident-section-heading"><h2>Incident drones</h2><span className="incident-count">{incident.droneIds.length}</span></div>
          <ul className="incident-device-list">
            {incident.droneIds.map((deviceId) => {
              const device = devices.find((candidate) => candidate.id === deviceId);
              return <li key={deviceId}><span className="incident-device-dot" /><span>{device?.name ?? deviceId}</span><small>{deviceId}</small></li>;
            })}
          </ul>
        </section>
        {warningHistory.length > 0 && <section className="incident-warning-section" aria-label="Drone warnings">
          <div className="incident-section-heading"><h2>Drone warnings</h2><span className="incident-count warning-count">{droneWarnings.length}</span></div>
          {warningHistory.map((warning) => <p key={warning.seq} className="incident-warning-item" data-level={warning.level}>
            <strong>{droneName(warning.deviceId)}</strong> {warning.message}
          </p>)}
        </section>}
        <section className="incident-streams-section">
          <div className="incident-section-heading"><h2>Drone telemetry</h2><span className="incident-count">{freshness.telemetry.length}</span></div>
          {incident.droneIds.map((deviceId) => <div className="incident-stream-group" key={deviceId}>
            <h3>{devices.find((device) => device.id === deviceId)?.name ?? deviceId}</h3>
            {freshness.telemetry.filter((stream) => stream.deviceId === deviceId).map((stream) => {
              const sample = incidentTelemetry.find((item) => item.deviceId === deviceId && item.attribute === stream.attribute);
              const fields = sample ? flattenTelemetry(sample.payload) : [];
              return <div className="incident-stream-block" key={stream.attribute}>
                <div className="incident-stream-head">
                  <span>{stream.attribute}</span>
                  <span className={`incident-freshness-badge freshness-${stream.state.toLowerCase()}`} data-testid={TESTIDS.telemetryFreshness(deviceId, stream.attribute)} data-freshness={stream.state} data-last-seen={stream.lastSeenAt ?? ''}>{stream.state}</span>
                </div>
                {fields.length > 0
                  ? <dl className="incident-telemetry-fields" data-testid={TESTIDS.telemetryFields(deviceId, stream.attribute)}>
                    {fields.map((field) => <div className="incident-telemetry-field" key={field.path} data-testid={TESTIDS.telemetryField(deviceId, stream.attribute, field.path)}>
                      <dt>{field.path}</dt><dd>{field.value}</dd>
                    </div>)}
                  </dl>
                  : <p className="incident-telemetry-empty">No data received</p>}
              </div>;
            })}
          </div>)}
        </section>
        <section className="incident-video-section">
          <div className="incident-section-heading"><h2>Drone video</h2></div>
          {videoSources.map((video) => <IncidentVideoFeed
            key={video.deviceId}
            deviceId={video.deviceId}
            deviceName={video.name}
            url={video.url}
            freshness={video.freshness}
            testId={TESTIDS.videoFreshness(video.deviceId)}
            report={reportVideoLiveness}
          />)}
        </section>
        <section className="incident-tools-section">
          <div className="incident-section-heading"><h2>Shared markers</h2><span className="incident-count">{incident.markers.length}</span></div>
          <div className="incident-marker-editor" data-testid={TESTIDS.markerCreator}>
            <div className="incident-marker-shapes" role="group" aria-label="Marker shape">
              {(['pin', 'circle', 'polygon'] as const).map((kind) => (
                <button key={kind} type="button" className={`incident-tool-chip ${shapeKind === kind ? 'active' : ''}`} aria-pressed={shapeKind === kind} disabled={readOnly} onClick={() => beginPlacement(kind)}>
                  {kind === 'pin' ? 'Pin' : kind === 'circle' ? 'Circle zone' : 'Polygon zone'}
                </button>
              ))}
            </div>
            {placement && <p className="incident-map-instruction">{placement.kind === 'polygon' ? `Click map for vertices (${placement.points.length}/3 minimum)` : 'Click the map to place the marker'}</p>}
            <label className="incident-field"><span>Label</span><input value={markerLabel} maxLength={100} disabled={readOnly} onChange={(event) => setMarkerLabel(event.target.value)} placeholder="e.g. North access blocked" /></label>
            <label className="incident-field"><span>Category</span><select value={markerCategory} disabled={readOnly} onChange={(event) => setMarkerCategory(event.target.value as IncidentMarkerCategory)}>{INCIDENT_MARKER_CATEGORIES.map((category) => <option key={category} value={category}>{category}</option>)}</select></label>
            {shapeKind === 'circle' && <label className="incident-field"><span>Radius (m)</span><input type="number" min={5} max={100000} value={circleRadius} disabled={readOnly} onChange={(event) => setCircleRadius(Number(event.target.value))} /></label>}
            <div className="incident-marker-actions">
              <button type="button" className="btn btn-primary" disabled={readOnly || !placement || !markerShape() || !markerLabel.trim()} onClick={() => void saveMarker()}>{editingMarkerId ? 'Save marker' : 'Place marker'}</button>
              {placement && <button type="button" className="btn-ghost" onClick={() => { setPlacement(null); setEditingMarkerId(null); }}>Cancel</button>}
            </div>
          </div>
          <ul className="incident-marker-list" data-testid={TESTIDS.markerList}>
            {incident.markers.map((marker) => (
              <li key={marker.id}>
                <span className={`incident-marker-symbol marker-${marker.category.toLowerCase().replace(/[^a-z]+/g, '-')}`} />
                <span className="incident-marker-copy"><strong>{marker.label}</strong><small>{marker.category} · {marker.creatorName}</small></span>
                {!readOnly && <span className="incident-marker-actions"><button type="button" aria-label={`Edit ${marker.label}`} onClick={() => editMarker(marker)}>Edit</button><button type="button" aria-label={`Delete ${marker.label}`} onClick={() => void deleteMarker(marker.id)}>×</button></span>}
              </li>
            ))}
            {!incident.markers.length && <li className="incident-empty muted">No shared markers</li>}
          </ul>
        </section>
        <section className="incident-location-section">
          <div className="incident-section-heading"><h2>Field location</h2></div>
          <p className="incident-map-instruction">Movement simulation centers near {center.latitude.toFixed(4)}, {center.longitude.toFixed(4)}.</p>
          <div className="incident-location-actions">
            <button type="button" className="btn" data-testid={TESTIDS.locationShare} disabled={readOnly || !connection} onClick={toggleLocationSharing}>{locationSharing ? 'Stop sharing' : 'Share my location'}</button>
            <button type="button" className="btn" data-testid={TESTIDS.simulateMovement} disabled={readOnly || !connection} onClick={toggleSimulation}>{simulating ? 'Stop movement' : 'Simulate Field Movement'}</button>
          </div>
          {error && <p className="incident-error" role="alert">{error}</p>}
        </section>
      </aside>
      <main className="incident-map-area" data-testid={TESTIDS.incidentMap}>
        {bannerWarnings.length > 0 && <div className="incident-warning-banner" role="alert" data-testid={TESTIDS.warningBanner}>
          {bannerWarnings.map((warning) => <p key={warning.seq} data-testid={TESTIDS.warningItem(warning.seq)} data-level={warning.level}>
            <span className="incident-warning-tag">{warning.level === 'error' ? 'ERROR' : 'WARNING'}</span>
            <strong>{droneName(warning.deviceId)}</strong>
            <span>{warning.message}{warning.code && warning.code !== warning.message ? ` (${warning.code})` : ''}</span>
            <time>{formatTime(warning.ts)}</time>
          </p>)}
        </div>}
        {incident.droneIds.length ? (
          <Suspense fallback={<div className="map-loading">Loading incident map…</div>}>
            <CesiumMap
              deviceIds={incident.droneIds}
              markers={incident.markers}
              participants={incident.participants}
              locations={incident.locations}
              onPositionPick={handleMapPosition}
            />
          </Suspense>
        ) : <div className="incident-map-empty">Waiting for incident details…</div>}
        {placement && <div className="incident-map-hint">{placement.points.length} point{placement.points.length === 1 ? '' : 's'} selected</div>}
      </main>
      <aside className={`incident-drawer ${drawerOpen ? 'open' : 'collapsed'}`}>
        <header className="incident-drawer-header">
          <div><p className="incident-kicker">LIVE COORDINATION</p><h2>{drawerTab === 'chat' ? 'Messages' : drawerTab === 'updates' ? 'Field updates' : 'Timeline / Catch-Up'}</h2></div>
          <button type="button" className="incident-drawer-toggle" aria-label={drawerOpen ? 'Collapse coordination drawer' : 'Expand coordination drawer'} onClick={() => setDrawerOpen((open) => !open)}>{drawerOpen ? '›' : '‹'}</button>
        </header>
        {drawerOpen && <>
          <div className="incident-drawer-tabs" role="tablist" aria-label="Coordination views">
            <button type="button" role="tab" aria-selected={drawerTab === 'chat'} className={drawerTab === 'chat' ? 'active' : ''} onClick={() => setDrawerTab('chat')}>Chat</button>
            <button type="button" role="tab" aria-selected={drawerTab === 'updates'} className={drawerTab === 'updates' ? 'active' : ''} onClick={() => setDrawerTab('updates')}>Field updates</button>
            <button type="button" role="tab" aria-selected={drawerTab === 'timeline'} className={drawerTab === 'timeline' ? 'active' : ''} data-testid={TESTIDS.timelineTab} onClick={() => setDrawerTab('timeline')}>Timeline</button>
          </div>
          {drawerTab === 'chat' ? <>
            <div className="incident-chat-tabs" role="tablist" aria-label="Chat channels">
              <button type="button" role="tab" aria-selected={chatTab === 'broadcast'} className={chatTab === 'broadcast' ? 'active' : ''} data-testid={TESTIDS.chatTabBroadcast} onClick={() => setChatTab('broadcast')}>All Responders</button>
              <button type="button" role="tab" aria-selected={chatTab === 'role'} className={chatTab === 'role' ? 'active' : ''} data-testid={TESTIDS.chatTabRole} onClick={() => setChatTab('role')}>Role Group</button>
              <button type="button" role="tab" aria-selected={chatTab === 'direct'} className={chatTab === 'direct' ? 'active' : ''} data-testid={TESTIDS.chatTabDirect} onClick={() => setChatTab('direct')}>Direct</button>
            </div>
            {chatTab === 'role' && <label className="incident-channel-select"><span>Send to</span><select value={roleTarget} onChange={(event) => setRoleTarget(event.target.value as IncidentParticipantRole)}>{INCIDENT_PARTICIPANT_ROLES.map((role) => <option key={role} value={role}>{ROLE_LABELS[role]}</option>)}</select></label>}
            {chatTab === 'direct' && <label className="incident-channel-select"><span>Message</span><select value={selectedDirect} onChange={(event) => setDirectTarget(event.target.value)}>{activeParticipants.map((participant) => <option key={participant.id} value={participant.id}>{participant.name}</option>)}</select></label>}
            <div className="incident-message-list" aria-live="polite">
              {visibleMessages.map((message) => <article key={message.id} className={`incident-message ${message.senderId === actorId ? 'mine' : ''}`}><header><strong>{message.senderName}</strong><time>{formatTime(message.ts)}</time></header><p>{message.text}</p></article>)}
              {!visibleMessages.length && <p className="incident-empty muted">No messages in this channel yet.</p>}
            </div>
            <form className="incident-message-form" onSubmit={(event) => void sendMessage(event)}>
              <textarea aria-label="Message" rows={2} maxLength={4000} value={messageText} disabled={readOnly || (chatTab === 'direct' && !selectedDirect)} onChange={(event) => setMessageText(event.target.value)} placeholder={readOnly ? 'Incident is read-only' : 'Write a message…'} data-testid={TESTIDS.messageInput} />
              <button className="btn btn-primary" type="submit" disabled={readOnly || !messageText.trim() || !connection || (chatTab === 'direct' && !selectedDirect)} data-testid={TESTIDS.messageSend}>Send</button>
            </form>
          </> : drawerTab === 'updates' ? <>
            <div className="incident-field-update-feed" data-testid={TESTIDS.fieldUpdateFeed}>
              {incident.fieldUpdates.map((update) => <article className="incident-field-update" key={update.id}>
                <header><span className={`incident-update-status status-${update.status}`}>{FIELD_STATUSES.find((status) => status.value === update.status)?.label}</span><time>{formatTime(update.ts)}</time></header>
                <p>{update.text}</p>
                <small>{update.senderName} · {ROLE_LABELS[update.senderRole]}</small>
                {update.markerId && <p className="incident-update-link">Map marker: {incident.markers.find((marker) => marker.id === update.markerId)?.label ?? 'Removed marker'}</p>}
                {update.location && <p className="incident-update-link">Location {update.location.latitude.toFixed(4)}, {update.location.longitude.toFixed(4)}</p>}
                {update.attachment && <img className="incident-attachment-preview" src={update.attachment.dataUrl} alt={update.attachment.name} />}
              </article>)}
              {!incident.fieldUpdates.length && <p className="incident-empty muted">No field updates yet.</p>}
            </div>
            <form className="incident-field-update-form" onSubmit={(event) => void sendFieldUpdate(event)}>
              <label className="incident-channel-select"><span>Status</span><select value={fieldStatus} disabled={readOnly} onChange={(event) => setFieldStatus(event.target.value as IncidentFieldUpdateStatus)}>{FIELD_STATUSES.map((status) => <option key={status.value} value={status.value}>{status.label}</option>)}</select></label>
              <label className="incident-channel-select"><span>Map marker (optional)</span><select value={fieldMarkerId} disabled={readOnly} onChange={(event) => setFieldMarkerId(event.target.value)}><option value="">No linked marker</option>{incident.markers.map((marker) => <option key={marker.id} value={marker.id}>{marker.label}</option>)}</select></label>
              <textarea rows={3} maxLength={2000} value={fieldText} disabled={readOnly} onChange={(event) => setFieldText(event.target.value)} placeholder="Record an observation or status…" data-testid={TESTIDS.fieldUpdateInput} />
              <div className="incident-attachment-row"><input type="file" accept="image/*" disabled={readOnly} aria-label="Attach an image" onChange={(event) => uploadAttachment(event.target.files?.[0])} /><span>{attachment?.name ?? ''}</span></div>
              <button className="btn btn-primary" type="submit" disabled={readOnly || !fieldText.trim() || !connection} data-testid={TESTIDS.fieldUpdateSend}>Post update</button>
            </form>
          </> : <>
            <div className="incident-timeline-summary">
              <span className={`incident-freshness-badge ${integrityClass}`} data-testid={TESTIDS.timelineIntegrity} data-integrity={integrityState}>
                {integrityLabel}
              </span>
              {timelineIntegrity?.sealed && <span className="incident-seal-label">SEALED</span>}
            </div>
            <p className="incident-timeline-note">
              {readOnly ? 'Read-only post-incident audit' : 'Catch-up'} · {timeline.length} event{timeline.length === 1 ? '' : 's'}
              {timelineIntegrity?.headHash ? ` · head ${timelineIntegrity.headHash.slice(0, 12)}` : ''}
            </p>
            <ol className="incident-timeline-list" data-testid={TESTIDS.timelineList}>
              {timeline.map((event) => <li key={`${event.seq}:${event.hash}`} data-testid={TESTIDS.timelineItem(event.seq)} data-event-type={event.type} data-seq={event.seq}>
                <span className="incident-timeline-seq">{String(event.seq).padStart(3, '0')}</span>
                <div className="incident-timeline-content">
                  <strong>{timelineLabel(event, incident.participants)}</strong>
                  <time dateTime={event.ts}>{new Date(event.ts).toLocaleString([], { dateStyle: 'short', timeStyle: 'medium' })}</time>
                  <small data-testid={TESTIDS.timelineHash(event.seq)} data-hash={event.hash} data-previous-hash={event.previousHash}>SHA-256 · {event.hash.slice(0, 12)} ← {event.previousHash.slice(0, 8)}</small>
                </div>
              </li>)}
              {!timeline.length && <li className="incident-empty muted">Timeline is empty.</li>}
            </ol>
          </>}
        </>}
      </aside>
    </section>
  );
}

interface IncidentFieldUpdateAttachment {
  name: string;
  mimeType: string;
  dataUrl: string;
}
