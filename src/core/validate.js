// Shared validation kernel (A10, #82; size limits M7, #50).
//
// One validator for every tool argument, on both surfaces: app.js
// checks MCP tools/call arguments against the tool's declared
// inputSchema before the handler runs, and each module's REST route
// wrappers run the SAME schema over the arguments they build from the
// body/query/path. REST and MCP therefore accept and reject identically;
// the per-module hand-rolled validators are gone.
//
// The supported subset is exactly what the tools declare:
//   type: "string" | "number" | "integer" | "boolean" | "object" |
//         "array" | "null", or an array of those (e.g. ["string", "null"])
//   required / properties (objects; unknown keys are rejected)
//   string: maxLength (raw length), minLength (measured on the TRIMMED
//           value, so minLength: 1 is the suite's "non-empty" rule),
//           enum, format: "date" (a real YYYY-MM-DD calendar date)
//   array: maxItems / minItems, and items (a schema applied to every
//          element; added for the recipes module's string lists, #166)
//   number/integer: minimum, maximum, exclusiveMinimum (numeric form),
//           multipleOf (with float tolerance, e.g. 0.1 for 1dp values)
//   enum on any type (membership is exact, null included when listed)
//
// Failures throw the standard 400 validation_error (core/errors.js),
// with the field path in the message ("nutrition.kcal must be ...").
// Cross-field and stateful rules (a date range's span, an odometer
// running backwards, exactly-one-of) are NOT schema-expressible and
// stay in the module handlers as semantic checks.

import { badRequest } from "./errors.js";
import { isValidDateStr } from "./time.js";

function typeName(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function matchesType(v, t) {
  switch (t) {
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "integer": return Number.isInteger(v);
    case "boolean": return typeof v === "boolean";
    case "object": return v !== null && typeof v === "object" && !Array.isArray(v);
    case "array": return Array.isArray(v);
    case "null": return v === null;
    default: return false;
  }
}

const ARTICLES = { string: "a string", number: "a number", integer: "an integer", boolean: "a boolean", object: "an object", array: "an array", null: "null" };

function describeTypes(types) {
  return types.map((t) => ARTICLES[t] ?? t).join(" or ");
}

function validateValue(schema, value, field) {
  if (!schema || typeof schema !== "object") return;

  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    throw badRequest(`${field} must be one of ${schema.enum.map((e) => String(e)).join("|")}`);
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      throw badRequest(`${field} must be ${describeTypes(types)}`);
    }
  }

  if (typeof value === "string") {
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      throw badRequest(`${field} must be at most ${schema.maxLength} characters`);
    }
    if (schema.minLength !== undefined && value.trim().length < schema.minLength) {
      throw badRequest(schema.minLength === 1
        ? `${field} must be non-empty`
        : `${field} must be at least ${schema.minLength} characters`);
    }
    if (schema.format === "date" && !isValidDateStr(value)) {
      throw badRequest(`${field} must be a YYYY-MM-DD date`);
    }
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      throw badRequest(`${field} must be >= ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      throw badRequest(`${field} must be <= ${schema.maximum}`);
    }
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      throw badRequest(`${field} must be > ${schema.exclusiveMinimum}`);
    }
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) {
      throw badRequest(`${field} must be < ${schema.exclusiveMaximum}`);
    }
    if (schema.multipleOf !== undefined) {
      const q = value / schema.multipleOf;
      if (Math.abs(q - Math.round(q)) > 1e-9) {
        const dp = String(schema.multipleOf).split(".")[1]?.length ?? 0;
        throw badRequest(dp > 0
          ? `${field} must be a number with max ${dp} decimal place${dp === 1 ? "" : "s"}`
          : `${field} must be a multiple of ${schema.multipleOf}`);
      }
    }
  }

  if (Array.isArray(value)) {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      throw badRequest(`${field} must have at most ${schema.maxItems} items`);
    }
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      throw badRequest(`${field} must have at least ${schema.minItems} items`);
    }
    if (schema.items !== undefined) {
      value.forEach((item, i) => validateValue(schema.items, item, `${field}.${i}`));
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)
      && (schema.properties !== undefined || schema.required !== undefined)) {
    validateObject(schema, value, field);
  }
}

function validateObject(schema, obj, prefix) {
  const props = schema.properties ?? {};
  for (const key of Object.keys(obj)) {
    if (!Object.prototype.hasOwnProperty.call(props, key)) {
      throw badRequest(`unknown argument: ${prefix ? `${prefix}.` : ""}${key}`);
    }
  }
  for (const key of schema.required ?? []) {
    if (obj[key] === undefined) {
      throw badRequest(`${prefix ? `${prefix}.` : ""}${key} is required`);
    }
  }
  for (const [key, propSchema] of Object.entries(props)) {
    if (obj[key] !== undefined) {
      validateValue(propSchema, obj[key], prefix ? `${prefix}.${key}` : key);
    }
  }
}

// Validate `args` (a plain object) against a tool's declared
// inputSchema. Returns args unchanged on success; throws
// 400 validation_error on the first violation.
export function validateArgs(schema, args) {
  if (!schema) return args;
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw badRequest("arguments must be an object");
  }
  validateObject(schema, args, "");
  return args;
}
