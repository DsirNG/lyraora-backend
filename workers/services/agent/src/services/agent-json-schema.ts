/**
 * Workers-safe (zero `eval` / `new Function`) JSON Schema validator for Agent tool arguments.
 */

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function matchesSingleType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "object":
      return isObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

function deepEquals(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, idx) => deepEquals(item, right[idx]));
  }
  if (isObject(left) && isObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && deepEquals(left[key], right[key]));
  }
  return false;
}

export function validateAgainstJsonSchema(
  schema: unknown,
  value: unknown,
  path = "$",
): string | null {
  if (!isObject(schema) || Object.keys(schema).length === 0) return null;

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const ok = schema.anyOf.some((branch) => validateAgainstJsonSchema(branch, value, path) === null);
    if (!ok) return `${path} 不符合任一允许的参数结构`;
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const matches = schema.oneOf.filter((branch) => validateAgainstJsonSchema(branch, value, path) === null).length;
    if (matches !== 1) return `${path} 不符合唯一允许的参数结构`;
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type)
      ? schema.type.filter((item): item is string => typeof item === "string")
      : typeof schema.type === "string" ? [schema.type] : [];
    if (types.length > 0 && !types.some((expected) => matchesSingleType(value, expected))) {
      return `${path} 类型无效，期望 ${types.join("|")}`;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((allowed) => deepEquals(allowed, value))) {
    return `${path} 取值不在允许枚举范围内`;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${path} 不能小于 ${schema.minimum}`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${path} 不能大于 ${schema.maximum}`;
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return `${path} 长度不能小于 ${schema.minLength}`;
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return `${path} 长度不能超过 ${schema.maxLength}`;
    }
    if (typeof schema.pattern === "string") {
      try {
        const regex = new RegExp(schema.pattern, "u");
        if (!regex.test(value)) return `${path} 格式不符合规则`;
      } catch {
        // Ignore non-ECMA regex patterns in external MCP schemas.
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${path} 元素数量不能少于 ${schema.minItems}`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${path} 元素数量不能超过 ${schema.maxItems}`;
    }
    if (isObject(schema.items)) {
      for (let idx = 0; idx < value.length; idx++) {
        const itemError = validateAgainstJsonSchema(schema.items, value[idx], `${path}[${idx}]`);
        if (itemError) return itemError;
      }
    }
  }

  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : null;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === undefined)) {
          return `${path} 缺少必填字段 ${reqKey}`;
        }
      }
    }
    for (const [key, propValue] of Object.entries(value)) {
      if (propValue === undefined) continue;
      if (properties && Object.prototype.hasOwnProperty.call(properties, key)) {
        const propError = validateAgainstJsonSchema(properties[key], propValue, `${path}.${key}`);
        if (propError) return propError;
      } else if (schema.additionalProperties === false) {
        return `${path} 包含未声明字段 ${key}`;
      } else if (isObject(schema.additionalProperties)) {
        const extraError = validateAgainstJsonSchema(schema.additionalProperties, propValue, `${path}.${key}`);
        if (extraError) return extraError;
      }
    }
  }

  return null;
}
