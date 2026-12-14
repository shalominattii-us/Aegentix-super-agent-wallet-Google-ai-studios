// Zero-dependency Versioned Schema Registry & Deterministic Validator
// Compatible with Node.js and Cloudflare Workers

const SCHEMA_ID_RE = /^[a-z0-9][a-z0-9._-]*@[1-9][0-9]*$/;

function getType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesType(value, expectedType) {
  if (Array.isArray(expectedType)) {
    return expectedType.some((t) => matchesType(value, t));
  }
  if (expectedType === 'integer') {
    return typeof value === 'number' && Number.isInteger(value);
  }
  if (expectedType === 'number') {
    return typeof value === 'number' && Number.isFinite(value);
  }
  return getType(value) === expectedType;
}

/**
 * Deterministic lightweight JSON-schema-like validator.
 * Supports: type, required, enum, min/max (minimum/maximum), minLength/maxLength,
 * minItems/maxItems, pattern, properties, items, additionalProperties.
 */
export function validateValue(schema, value, path = '$', errors = []) {
  if (!schema || typeof schema !== 'object') {
    return errors;
  }

  if (schema.type !== undefined && !matchesType(value, schema.type)) {
    errors.push({
      path,
      code: 'type_mismatch',
      message: `Expected type ${Array.isArray(schema.type) ? schema.type.join('|') : schema.type}, got ${getType(value)}`,
    });
    return errors;
  }

  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    errors.push({
      path,
      code: 'enum_mismatch',
      message: `Value must be one of: ${schema.enum.join(', ')}`,
    });
  }

  if (typeof value === 'number') {
    const min = schema.min ?? schema.minimum;
    const max = schema.max ?? schema.maximum;
    if (min !== undefined && value < min) {
      errors.push({ path, code: 'min_violation', message: `Value ${value} is less than minimum ${min}` });
    }
    if (max !== undefined && value > max) {
      errors.push({ path, code: 'max_violation', message: `Value ${value} exceeds maximum ${max}` });
    }
  }

  if (typeof value === 'string') {
    const minLen = schema.minLength ?? schema.min;
    const maxLen = schema.maxLength ?? schema.max;
    if (minLen !== undefined && value.length < minLen) {
      errors.push({
        path,
        code: 'min_length_violation',
        message: `String length ${value.length} is less than ${minLen}`,
      });
    }
    if (maxLen !== undefined && value.length > maxLen) {
      errors.push({
        path,
        code: 'max_length_violation',
        message: `String length ${value.length} exceeds ${maxLen}`,
      });
    }
    if (schema.pattern !== undefined) {
      const re = schema.pattern instanceof RegExp ? schema.pattern : new RegExp(schema.pattern);
      if (!re.test(value)) {
        errors.push({
          path,
          code: 'pattern_mismatch',
          message: `String does not match pattern ${re}`,
        });
      }
    }
  }

  if (Array.isArray(value)) {
    const minItems = schema.minItems ?? schema.min;
    const maxItems = schema.maxItems ?? schema.max;
    if (minItems !== undefined && value.length < minItems) {
      errors.push({
        path,
        code: 'min_items_violation',
        message: `Array length ${value.length} is less than ${minItems}`,
      });
    }
    if (maxItems !== undefined && value.length > maxItems) {
      errors.push({
        path,
        code: 'max_items_violation',
        message: `Array length ${value.length} exceeds ${maxItems}`,
      });
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        validateValue(schema.items, value[i], `${path}[${i}]`, errors);
      }
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties ?? {};
    const required = schema.required ?? [];

    for (const reqKey of required) {
      if (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === undefined) {
        errors.push({
          path: `${path}.${reqKey}`,
          code: 'required_missing',
          message: `Missing required property "${reqKey}"`,
        });
      }
    }

    const keys = Object.keys(value).sort();
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        validateValue(props[key], value[key], `${path}.${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push({
          path: `${path}.${key}`,
          code: 'additional_property',
          message: `Additional property "${key}" is not allowed`,
        });
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateValue(schema.additionalProperties, value[key], `${path}.${key}`, errors);
      }
    }
  }

  return errors;
}

export class SchemaRegistry {
  #schemas = new Map();

  register(schemaId, schema) {
    if (typeof schemaId !== 'string' || !SCHEMA_ID_RE.test(schemaId)) {
      throw new Error(`Invalid schemaId "${schemaId}": expected "name@version" (e.g. aegentix.event@1)`);
    }
    if (!schema || typeof schema !== 'object') {
      throw new Error(`Invalid schema definition for "${schemaId}"`);
    }
    this.#schemas.set(schemaId, schema);
    return this;
  }

  get(schemaId) {
    return this.#schemas.get(schemaId) ?? null;
  }

  has(schemaId) {
    return this.#schemas.has(schemaId);
  }

  list() {
    return Array.from(this.#schemas.keys()).sort();
  }

  validateEnvelope(schemaId, payload) {
    const schema = this.#schemas.get(schemaId);
    if (!schema) {
      return {
        ok: false,
        schemaId,
        errors: [
          {
            path: '$',
            code: 'unknown_schema',
            message: `Schema "${schemaId}" is not registered`,
          },
        ],
      };
    }

    const errors = validateValue(schema, payload, '$', []);
    if (errors.length > 0) {
      return { ok: false, schemaId, errors };
    }
    return { ok: true, schemaId, value: payload };
  }
}

export const CORE_SCHEMAS = Object.freeze({
  'aegentix.event@1': {
    type: 'object',
    additionalProperties: false,
    required: ['eventId', 'type', 'source', 'timestamp'],
    properties: {
      eventId: { type: 'string', minLength: 1, maxLength: 128 },
      type: { type: 'string', minLength: 1, maxLength: 128 },
      source: { type: 'string', minLength: 1, maxLength: 128 },
      timestamp: { type: 'string', minLength: 10, maxLength: 64 },
      severity: { type: 'string', enum: ['debug', 'info', 'warn', 'error', 'critical'] },
      payload: { type: 'object' },
    },
  },
  'aegentix.payout@1': {
    type: 'object',
    additionalProperties: false,
    required: ['payoutId', 'recipient', 'amountCents', 'currency', 'status'],
    properties: {
      payoutId: { type: 'string', minLength: 1, maxLength: 128 },
      recipient: { type: 'string', minLength: 1, maxLength: 256 },
      amountCents: { type: 'integer', min: 1, max: 1000000000 },
      currency: { type: 'string', enum: ['USD', 'EUR', 'GBP', 'USDC'] },
      status: { type: 'string', enum: ['pending', 'approved', 'settled', 'rejected'] },
      createdAt: { type: 'string', minLength: 10, maxLength: 64 },
      metadata: { type: 'object' },
    },
  },
  'aegentix.swarm_task@1': {
    type: 'object',
    additionalProperties: false,
    required: ['taskId', 'role', 'action', 'priority'],
    properties: {
      taskId: { type: 'string', minLength: 1, maxLength: 128 },
      role: { type: 'string', enum: ['cadet', 'operator', 'commander', 'sovereign'] },
      action: { type: 'string', minLength: 1, maxLength: 128 },
      priority: { type: 'integer', min: 1, max: 10 },
      assignedTo: { type: 'string', minLength: 1, maxLength: 128 },
      payload: { type: 'object' },
      createdAt: { type: 'string', minLength: 10, maxLength: 64 },
    },
  },
});

export function createDefaultRegistry() {
  const registry = new SchemaRegistry();
  for (const [id, schema] of Object.entries(CORE_SCHEMAS)) {
    registry.register(id, schema);
  }
  return registry;
}

export const defaultRegistry = createDefaultRegistry();

export function registerSchema(schemaId, schema) {
  return defaultRegistry.register(schemaId, schema);
}

export function getSchema(schemaId) {
  return defaultRegistry.get(schemaId);
}

export function listSchemas() {
  return defaultRegistry.list();
}

export function validateEnvelope(schemaId, payload) {
  return defaultRegistry.validateEnvelope(schemaId, payload);
}
