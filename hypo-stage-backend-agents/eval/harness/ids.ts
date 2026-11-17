import crypto from 'crypto';

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/**
 * Deterministic UUIDs for readable dataset keys, so that the same key always gets the same
 * id (and prompts are identical across runs), plus the reverse mapping for the output.
 */
export class KeyMap {
  private readonly toId = new Map<string, string>();
  private readonly toKey = new Map<string, string>();

  constructor(private readonly namespace: string) {}

  id(key: string): string {
    let id = this.toId.get(key);
    if (!id) {
      id = uuidFrom(`${this.namespace}:${key}`);
      this.toId.set(key, id);
      this.toKey.set(id, key);
    }
    return id;
  }

  key(id: string | null | undefined): string | null {
    if (!id) return null;
    return this.toKey.get(id) ?? id;
  }

  /** Replaces every known UUID inside a JSON-serializable value with its key. */
  rekey<T>(value: T): T {
    if (value === undefined) return value;
    const json = JSON.stringify(value).replace(UUID_PATTERN, id => this.toKey.get(id) ?? id);
    return JSON.parse(json);
  }
}

/** Name-based UUID (version 5 layout, SHA-1). */
function uuidFrom(name: string): string {
  const hash = crypto.createHash('sha1').update(name).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
