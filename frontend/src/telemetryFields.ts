/**
 * Turns any telemetry payload into flat key/value rows without knowing its
 * schema, so attributes the simulator invents later are shown automatically.
 */
export interface TelemetryField {
  /** Dot/bracket path, e.g. `position.latitude` or `cells[2]`. */
  path: string;
  value: string;
}

export const MAX_TELEMETRY_FIELDS = 60;
const MAX_DEPTH = 5;
const MAX_STRING_LENGTH = 160;

function formatPrimitive(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return '—';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    return Number.isInteger(value) ? String(value) : String(Math.round(value * 1e6) / 1e6);
  }
  if (typeof value === 'string') return value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}…` : value;
  return String(value);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '—';
  } catch {
    return '[value unavailable]';
  }
}

export function flattenTelemetry(payload: unknown): TelemetryField[] {
  const fields: TelemetryField[] = [];

  const visit = (value: unknown, path: string, depth: number) => {
    if (fields.length >= MAX_TELEMETRY_FIELDS) return;
    if (value === null || typeof value !== 'object') {
      fields.push({ path: path || 'value', value: formatPrimitive(value) });
      return;
    }
    const isArray = Array.isArray(value);
    const entries: Array<[string, unknown]> = isArray
      ? (value as unknown[]).map((item, index) => [`[${index}]`, item])
      : Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      fields.push({ path: path || 'value', value: isArray ? '[]' : '{}' });
      return;
    }
    if (depth >= MAX_DEPTH) {
      fields.push({ path: path || 'value', value: safeJson(value) });
      return;
    }
    for (const [key, child] of entries) {
      const childPath = !path ? key : key.startsWith('[') ? `${path}${key}` : `${path}.${key}`;
      visit(child, childPath, depth + 1);
    }
  };

  visit(payload, '', 0);
  return fields;
}
