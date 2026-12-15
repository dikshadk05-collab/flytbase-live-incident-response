/**
 * LLM-assisted edge-case planner and executor.
 *
 *  - Reads the live backend state, then asks an LLM (Anthropic, OpenAI or Gemini, whichever key is set)
 *    which edge-case templates to run and how to explain the failures in plain English.
 *  - Templates are a fixed allowlist. The model can only choose names from it; it never supplies URLs,
 *    request bodies or code, so nothing it returns is executed directly.
 *  - With no API key, or if the call fails, it runs every template with a deterministic summary.
 */
import { io, type Socket } from 'socket.io-client';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';
const ROLE = 'fire';

export interface FailureInput {
  title: string;
  error: string;
}

export interface EdgeCaseResult {
  name: string;
  expectation: string;
  status: 'pass' | 'fail' | 'error';
  detail: string;
}

export interface AgentOutput {
  provider: string;
  model: string | null;
  planned: boolean;
  summary: string[];
  liveState: Record<string, unknown>;
  edgeCases: EdgeCaseResult[];
}

interface Verdict {
  ok: boolean;
  detail: string;
}

interface Template {
  expectation: string;
  run: () => Promise<Verdict>;
}

async function http(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const requestHeaders: Record<string, string> = { ...headers };
  const init: RequestInit = { method, headers: requestHeaders };
  if (body !== undefined) {
    requestHeaders['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${API_URL}${path}`, init);
  let json: any;
  try {
    json = await res.json();
  } catch {
    json = undefined;
  }
  return { status: res.status, body: json };
}

async function freshIncident(): Promise<{ id: string; ownerKey: string; inviteToken: string; droneId: string }> {
  const devices = await http('GET', '/api/devices');
  const droneId = (devices.body?.devices ?? []).find((device: any) => device.type === 'drone')?.id as string | undefined;
  if (!droneId) throw new Error('no drone available for an edge-case incident');
  const created = await http('POST', '/api/incidents', { droneIds: [droneId] });
  if (created.status !== 201) throw new Error(`create incident failed (${created.status})`);
  return { id: created.body.id, ownerKey: created.body.ownerKey, inviteToken: created.body.inviteToken, droneId };
}

function joinSocket(incidentId: string, auth: Record<string, string>): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(`${API_URL}/incident`, {
      auth: { incidentId, ...auth },
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      timeout: 8_000,
    });
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', (error) => {
      socket.close();
      reject(new Error(`socket refused: ${error.message}`));
    });
  });
}

function ack(socket: Socket, event: string, payload: unknown): Promise<any> {
  return new Promise((resolve) => {
    socket.timeout(5_000).emit(event, payload, (error: Error | null, response: any) => {
      resolve(error ? { ok: false, error: 'timeout' } : response);
    });
  });
}

/** Creates an incident, joins a responder, and runs `fn` with that responder's socket. */
async function withResponderSocket(fn: (socket: Socket, incident: Awaited<ReturnType<typeof freshIncident>>) => Promise<Verdict>): Promise<Verdict> {
  const incident = await freshIncident();
  const joined = await http('POST', `/api/incidents/join/${incident.inviteToken}`, { name: 'Edge Probe', role: ROLE });
  if (joined.status >= 300) return { ok: false, detail: `join failed (${joined.status})` };
  const socket = await joinSocket(incident.id, { participantId: joined.body.participantId, sessionSecret: joined.body.sessionSecret });
  try {
    return await fn(socket, incident);
  } finally {
    socket.close();
  }
}

const TEMPLATES: Record<string, Template> = {
  join_same_name_twice: {
    expectation: 'Joining twice with the same name and role returns the same participant.',
    run: async () => {
      const incident = await freshIncident();
      const first = await http('POST', `/api/incidents/join/${incident.inviteToken}`, { name: 'Edge Twice', role: ROLE });
      const second = await http('POST', `/api/incidents/join/${incident.inviteToken}`, { name: 'Edge Twice', role: ROLE });
      const same = first.body?.participantId !== undefined && first.body.participantId === second.body?.participantId;
      return { ok: first.status < 300 && second.status === 200 && same, detail: `first ${first.status}, second ${second.status}, same id ${same}` };
    },
  },
  join_blank_name: {
    expectation: 'A blank name is rejected with 400.',
    run: async () => {
      const incident = await freshIncident();
      const r = await http('POST', `/api/incidents/join/${incident.inviteToken}`, { name: '   ', role: ROLE });
      return { ok: r.status === 400, detail: `status ${r.status}` };
    },
  },
  join_name_too_long: {
    expectation: 'A name over 80 characters is rejected with 400.',
    run: async () => {
      const incident = await freshIncident();
      const r = await http('POST', `/api/incidents/join/${incident.inviteToken}`, { name: 'x'.repeat(81), role: ROLE });
      return { ok: r.status === 400, detail: `status ${r.status}` };
    },
  },
  join_unknown_role: {
    expectation: 'An unknown responder role is rejected with 400.',
    run: async () => {
      const incident = await freshIncident();
      const r = await http('POST', `/api/incidents/join/${incident.inviteToken}`, { name: 'Edge Role', role: 'commander' });
      return { ok: r.status === 400, detail: `status ${r.status}` };
    },
  },
  join_after_close: {
    expectation: 'Joining a closed incident is rejected with 404 or 410.',
    run: async () => {
      const incident = await freshIncident();
      await http('POST', `/api/incidents/${incident.id}/close`, { ownerKey: incident.ownerKey }, { 'x-incident-owner-key': incident.ownerKey });
      const r = await http('POST', `/api/incidents/join/${incident.inviteToken}`, { name: 'Too Late', role: ROLE });
      return { ok: r.status === 404 || r.status === 410, detail: `status ${r.status}` };
    },
  },
  close_wrong_owner_key: {
    expectation: 'Closing with a wrong owner key is rejected with 403.',
    run: async () => {
      const incident = await freshIncident();
      const r = await http('POST', `/api/incidents/${incident.id}/close`, { ownerKey: 'wrong' }, { 'x-incident-owner-key': 'wrong' });
      return { ok: r.status === 403, detail: `status ${r.status}` };
    },
  },
  unknown_incident_404: {
    expectation: 'An unknown incident id returns 404.',
    run: async () => {
      const r = await http('GET', '/api/incidents/00000000-0000-4000-8000-000000000000');
      return { ok: r.status === 404, detail: `status ${r.status}` };
    },
  },
  sealed_chain_verifies: {
    expectation: 'Closing an incident seals it with an intact hash chain.',
    run: async () => {
      const incident = await freshIncident();
      const r = await http('POST', `/api/incidents/${incident.id}/close`, { ownerKey: incident.ownerKey }, { 'x-incident-owner-key': incident.ownerKey });
      const verified = r.body?.integrity?.verified === true && r.body?.integrity?.sealed === true;
      return { ok: r.status === 200 && verified, detail: `status ${r.status}, verified ${r.body?.integrity?.verified}, sealed ${r.body?.integrity?.sealed}` };
    },
  },
  marker_label_too_long: {
    expectation: 'A marker label over 100 characters is rejected in the socket ack.',
    run: () => withResponderSocket(async (socket, incident) => {
      const r = await ack(socket, 'marker:create', {
        clientEventId: `edge-${Date.now()}`,
        marker: { label: 'x'.repeat(101), category: 'Hazard', shape: { kind: 'pin', position: { latitude: 37.7, longitude: -122.4 } } },
      });
      return { ok: r.ok === false, detail: `ack ok=${r.ok}, error=${r.error ?? ''}` };
    }),
  },
  chat_blank_text: {
    expectation: 'A blank chat message is rejected in the socket ack.',
    run: () => withResponderSocket(async (socket) => {
      const r = await ack(socket, 'chat:send', { clientEventId: `edge-${Date.now()}`, channel: { type: 'broadcast' }, text: '   ' });
      return { ok: r.ok === false, detail: `ack ok=${r.ok}, error=${r.error ?? ''}` };
    }),
  },
  guest_command_rejected: {
    expectation: 'Drone commands from a responder are rejected in the socket ack.',
    run: () => withResponderSocket(async (socket, incident) => {
      const r = await ack(socket, 'command', { deviceId: incident.droneId, type: 'takeoff' });
      return { ok: r.ok === false, detail: `ack ok=${r.ok}, error=${r.error ?? ''}` };
    }),
  },
};

async function readLiveState(): Promise<Record<string, unknown>> {
  const [health, bugs, devices] = await Promise.all([
    http('GET', '/api/health').catch(() => ({ status: 0, body: null })),
    http('GET', '/api/incidents/debug/bugs').catch(() => ({ status: 0, body: null })),
    http('GET', '/api/devices').catch(() => ({ status: 0, body: null })),
  ]);
  const droneCount = (devices.body?.devices ?? []).filter((device: any) => device.type === 'drone').length;
  return {
    health: health.body ?? { status: health.status },
    bugFlags: bugs.body?.bugs ?? null,
    droneCount,
    templates: Object.keys(TEMPLATES),
  };
}

function plannerPrompt(state: Record<string, unknown>, failures: FailureInput[]): string {
  const catalogue = Object.entries(TEMPLATES).map(([name, template]) => `- ${name}: ${template.expectation}`).join('\n');
  return [
    'You are the QA planner for an incident-response cockpit. The failures below come from automated Playwright tests.',
    `Live backend state: ${JSON.stringify(state)}`,
    `Failing tests: ${failures.length ? JSON.stringify(failures.slice(0, 20)) : 'none'}`,
    'Edge-case templates you may choose from (pick up to 6, only from this list):',
    catalogue,
    'Reply with ONLY a JSON object: {"templates": ["name", ...], "summary": ["plain-English bullet", ...]}.',
    'Each summary bullet should say what failed, what it likely means for responders, and what to check next. If nothing failed, say so.',
  ].join('\n');
}

interface Completion {
  provider: string;
  model: string;
  text: string;
}

/** Uses whichever provider key is set. Returns null when none is configured. Throws on HTTP errors. */
async function complete(prompt: string): Promise<Completion | null> {
  const signal = AbortSignal.timeout(45_000);

  if (process.env.ANTHROPIC_API_KEY) {
    const model = process.env.ANTHROPIC_MODEL ?? 'claude-haiku-5-5';
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model, max_tokens: 1200, messages: [{ role: 'user', content: prompt }] }),
      signal,
    });
    if (!res.ok) throw new Error(`anthropic ${res.status}`);
    const json: any = await res.json();
    return { provider: 'anthropic', model, text: json.content?.[0]?.text ?? '' };
  }

  if (process.env.OPENAI_API_KEY) {
    const model = process.env.OPENAI_MODEL ?? 'gpt-4o-mini';
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: JSON.stringify({ model, temperature: 0, messages: [{ role: 'user', content: prompt }] }),
      signal,
    });
    if (!res.ok) throw new Error(`openai ${res.status}`);
    const json: any = await res.json();
    return { provider: 'openai', model, text: json.choices?.[0]?.message?.content ?? '' };
  }

  const geminiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  if (geminiKey) {
    const model = process.env.GEMINI_MODEL ?? 'gemini-2.0-flash';
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      signal,
    });
    if (!res.ok) throw new Error(`gemini ${res.status}`);
    const json: any = await res.json();
    return { provider: 'gemini', model, text: json.candidates?.[0]?.content?.parts?.[0]?.text ?? '' };
  }

  return null;
}

function parsePlan(text: string): { templates: string[]; summary: string[] } | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    const templates = Array.isArray(parsed.templates) ? parsed.templates.filter((name: unknown): name is string => typeof name === 'string') : [];
    const summary = Array.isArray(parsed.summary) ? parsed.summary.filter((line: unknown): line is string => typeof line === 'string') : [];
    return { templates, summary };
  } catch {
    return null;
  }
}

function deterministicSummary(failures: FailureInput[]): string[] {
  if (!failures.length) return ['All scheduled tests passed. There are no failures to explain.'];
  return [
    `${failures.length} test(s) failed.`,
    ...failures.map((failure) => `${failure.title}: ${failure.error.split('\n')[0].slice(0, 240)}`),
  ];
}

export async function runEdgeCaseAgent(input: { failures: FailureInput[] }): Promise<AgentOutput> {
  const liveState = await readLiveState();
  let names = Object.keys(TEMPLATES);
  let summary = deterministicSummary(input.failures);
  let provider = 'offline';
  let model: string | null = null;
  let planned = false;

  try {
    const completion = await complete(plannerPrompt(liveState, input.failures));
    if (completion) {
      const plan = parsePlan(completion.text);
      if (plan) {
        const chosen = plan.templates.filter((name) => name in TEMPLATES).slice(0, 6);
        names = chosen.length ? chosen : names;
        summary = plan.summary.length ? plan.summary : summary;
        provider = completion.provider;
        model = completion.model;
        planned = true;
      } else {
        summary = [...summary, 'The LLM reply was not valid JSON; the offline plan was used.'];
      }
    }
  } catch (error) {
    summary = [...summary, `LLM planner unavailable (${(error as Error).message}); the offline plan was used.`];
  }

  const edgeCases: EdgeCaseResult[] = [];
  for (const name of names) {
    const template = TEMPLATES[name];
    try {
      const verdict = await template.run();
      edgeCases.push({ name, expectation: template.expectation, status: verdict.ok ? 'pass' : 'fail', detail: verdict.detail });
    } catch (error) {
      edgeCases.push({ name, expectation: template.expectation, status: 'error', detail: (error as Error).message });
    }
  }

  return { provider, model, planned, summary, liveState, edgeCases };
}

const cell = (value: string) => value.replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** Markdown section for REPORT.md. */
export function renderAgentMarkdown(output: AgentOutput): string {
  const lines: string[] = [];
  lines.push('## Edge-case agent');
  lines.push('');
  lines.push(
    output.planned
      ? `Planner: ${output.provider}${output.model ? ` (${output.model})` : ''}`
      : 'Planner: offline fallback (no LLM key set, or the LLM call failed)',
  );
  lines.push('');
  lines.push('### Plain-English summary');
  lines.push('');
  for (const line of output.summary) lines.push(`- ${line}`);
  lines.push('');
  lines.push('### Edge-case checks');
  lines.push('');
  if (!output.edgeCases.length) {
    lines.push('No edge-case checks ran.');
  } else {
    lines.push('| Check | Expectation | Result | Detail |');
    lines.push('| --- | --- | --- | --- |');
    for (const check of output.edgeCases) {
      lines.push(`| ${cell(check.name)} | ${cell(check.expectation)} | ${check.status.toUpperCase()} | ${cell(check.detail)} |`);
    }
  }
  lines.push('');
  return lines.join('\n');
}
