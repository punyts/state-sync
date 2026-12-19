import { CHANGE_OPS, type ChangeOp } from "./Change.js";
import { PROTOCOL_VERSIONS, REJECTION_CODES, REQUEST_STATUSES, isRejectionCode, type ErrorMessage, type RequestStatus, type SyncErrorCode, type SyncMessage } from "./Messages.js";
import { isChangePath, isSyncPath } from "./Paths.js";

/** The most entries of an ordered map one read asks for */
export const MAX_READ_COUNT = 64;

/** The bounds parseMessage holds a message to */
export interface SyncLimits {
    /** The longest message, in characters of its JSON */
    maxMessageSize: number;
    /** The most changes in a changes or welcome message */
    maxChanges: number;
    /** The deepest nesting of a value; a primitive is depth 0 */
    maxDepth: number;
    maxPathLength: number;
    /** Change ids, client ids, error codes and emit names */
    maxIdLength: number;
    /** Ack reasons and error messages */
    maxReasonLength: number;
    maxNamespaceLength: number;
}

export const DEFAULT_SYNC_LIMITS: Readonly<SyncLimits> = Object.freeze({
    maxMessageSize: 16 * 1024 * 1024,
    maxChanges: 1000,
    maxDepth: 64,
    maxPathLength: 1024,
    maxIdLength: 128,
    maxReasonLength: 1024,
    maxNamespaceLength: 256
});

/** One namespace per app: dot-separated segments of letters, digits, "_" and "-" (apps.orders) */
const PATT_NAMESPACE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

export type ParseResult =
    | { ok: true; message: SyncMessage }
    | { ok: false; error: ErrorMessage };

type Shape = Record<string, unknown>;

/** An error to stop validation with; its message is the reason sent back */
class Invalid extends Error { }

const fail = (reason: string): never => {
    throw new Invalid(reason);
};

const checkRid = (rid: unknown) => {
    if (typeof rid !== "number" || !Number.isSafeInteger(rid) || rid < 0) {
        fail("rid must be a whole number");
    }
};

const isPlainObject = (value: unknown): value is Shape => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
};

/**
 * Checks that the object has every required key, no key outside required and optional, and no value that is undefined
 */
const checkKeys = (value: Shape, where: string, required: readonly string[], optional: readonly string[] = []) => {
    for (const key of required) {
        if (!(key in value)) {
            fail(`${where}: missing "${key}"`);
        }
    }
    for (const key of Object.keys(value)) {
        if (!required.includes(key) && !optional.includes(key)) {
            fail(`${where}: unknown key "${key}"`);
        }
        if (value[key] === undefined) {
            fail(`${where}: "${key}" is undefined`);
        }
    }
};

const checkString = (value: unknown, where: string, maxLength: number, allowEmpty = false): string => {
    if (typeof value !== "string") {
        return fail(`${where} must be a string`);
    }
    if (!allowEmpty && value.length === 0) {
        fail(`${where} must not be empty`);
    }
    if (value.length > maxLength) {
        fail(`${where} is longer than ${maxLength}`);
    }
    return value;
};

const checkRevision = (value: unknown, where: string, min = 0) => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
        fail(`${where} must be an integer of ${min} or more`);
    }
};

/**
 * Checks that the value is a JSON value: null, a boolean, a finite number, a string, an array or a plain object of JSON
 * values, nested no deeper than maxDepth, with no "__proto__" key
 */
const checkJson = (value: unknown, where: string, maxDepth: number, depth = 0): void => {
    switch (typeof value) {
        case "string":
        case "boolean":
            return;
        case "number":
            if (!Number.isFinite(value)) {
                fail(`${where} is not a JSON value`);
            }
            return;
        case "object":
            break;
        default:
            fail(`${where} is not a JSON value`);
    }
    if (value === null) {
        return;
    }
    if (depth >= maxDepth) {
        fail(`${where} is nested deeper than ${maxDepth}`);
    }
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index++) {
            if (!(index in value)) {
                fail(`${where} is not a JSON value`);
            }
            checkJson(value[index], where, maxDepth, depth + 1);
        }
        return;
    }
    if (!isPlainObject(value)) {
        fail(`${where} is not a JSON value`);
    }
    for (const key of Object.keys(value as Shape)) {
        if (key === "__proto__") {
            fail(`${where} has a "__proto__" key`);
        }
        checkJson((value as Shape)[key], where, maxDepth, depth + 1);
    }
};

const checkChange = (value: unknown, where: string, limits: SyncLimits, revised: boolean) => {
    if (!isPlainObject(value)) {
        return fail(`${where} must be an object`);
    }
    const required = revised ? ["id", "path", "op", "base", "revision"] : ["id", "path", "op", "base"];
    checkKeys(value, where, required, revised ? ["value", "ephemeral", "actor"] : ["value"]);
    if (revised && "ephemeral" in value && value.ephemeral !== true) {
        fail(`${where}.ephemeral must be true`);
    }
    checkString(value.id, `${where}.id`, limits.maxIdLength);
    if (revised && "actor" in value) {
        checkString(value.actor, `${where}.actor`, limits.maxIdLength);
    }
    const path = checkString(value.path, `${where}.path`, limits.maxPathLength);
    if (!CHANGE_OPS.includes(value.op as ChangeOp)) {
        fail(`${where}.op must be one of ${CHANGE_OPS.join(", ")}`);
    }
    if (!isChangePath(path, value.op as string)) {
        fail(`${where}.path is not a sync path`);
    }
    if (path === "$" && !isPlainObject(value.value)) {
        fail(`${where}.value of a replace of $ must be an object`);
    }
    if (value.op === "delete") {
        if ("value" in value) {
            fail(`${where}: a delete has no value`);
        }
    }
    else {
        if (!("value" in value)) {
            fail(`${where}: missing "value"`);
        }
        checkJson(value.value, `${where}.value`, limits.maxDepth);
        if (value.op === "merge" && !isPlainObject(value.value)) {
            fail(`${where}.value of a merge must be an object`);
        }
    }
    checkRevision(value.base, `${where}.base`);
    if (revised) {
        checkRevision(value.revision, `${where}.revision`, 1);
    }
};

const checkChanges = (value: unknown, where: string, limits: SyncLimits) => {
    if (!Array.isArray(value)) {
        return fail(`${where} must be an array`);
    }
    if (value.length > limits.maxChanges) {
        fail(`${where} has more than ${limits.maxChanges} changes`);
    }
    value.forEach((change, index) => checkChange(change, `${where}[${index}]`, limits, true));
};

const checkTime = (value: unknown, where: string) => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        fail(`${where} must be a time in milliseconds`);
    }
};

const checkCode = (value: unknown, where: string) => {
    if (!isRejectionCode(value)) {
        fail(`${where} must be one of ${REJECTION_CODES.join(", ")}`);
    }
};

const checkRequest = (value: unknown, where: string, limits: SyncLimits) => {
    if (!isPlainObject(value)) {
        return fail(`${where} must be an object`);
    }
    checkKeys(value, where, ["id", "path", "op", "base", "by", "mine", "at", "until", "status"], ["value", "decidedAt", "code", "note"]);
    const { by, mine, at, until, status, decidedAt, code, note, ...change } = value;
    checkChange(change, where, limits, false);
    checkString(by, `${where}.by`, limits.maxIdLength);
    if (typeof mine !== "boolean") {
        fail(`${where}.mine must be a boolean`);
    }
    checkTime(at, `${where}.at`);
    checkTime(until, `${where}.until`);
    if (!REQUEST_STATUSES.includes(status as RequestStatus)) {
        fail(`${where}.status must be one of ${REQUEST_STATUSES.join(", ")}`);
    }
    if (decidedAt !== undefined) {
        checkTime(decidedAt, `${where}.decidedAt`);
    }
    if (code !== undefined) {
        checkCode(code, `${where}.code`);
    }
    if (note !== undefined) {
        checkString(note, `${where}.note`, limits.maxReasonLength, true);
    }
};

const checkRequests = (value: unknown, where: string, limits: SyncLimits) => {
    if (!Array.isArray(value)) {
        return fail(`${where} must be an array`);
    }
    if (value.length > limits.maxChanges) {
        fail(`${where} has more than ${limits.maxChanges} requests`);
    }
    value.forEach((request, index) => checkRequest(request, `${where}[${index}]`, limits));
};

const checkNamespace = (value: unknown, limits: SyncLimits) => {
    const namespace = checkString(value, "namespace", limits.maxNamespaceLength);
    if (!PATT_NAMESPACE.test(namespace)) {
        fail("namespace must be dot-separated segments of letters, digits, \"_\" and \"-\"");
    }
};

const checkMessage = (message: Shape, limits: SyncLimits) => {
    switch (message.type) {
        case "hello":
            checkKeys(message, "hello", ["type", "namespace", "revision", "clientId", "protocol"], ["requests"]);
            checkNamespace(message.namespace, limits);
            checkRevision(message.revision, "revision");
            checkString(message.clientId, "clientId", limits.maxIdLength);
            if (!PROTOCOL_VERSIONS.includes(message.protocol as number)) {
                fail(`protocol must be one of ${PROTOCOL_VERSIONS.join(", ")}`);
            }
            if ("requests" in message && message.requests !== true) {
                fail("requests must be true");
            }
            return;
        case "welcome":
            checkKeys(message, "welcome", ["type", "namespace", "revision"], ["changes", "snapshot", "durable", "requests"]);
            checkNamespace(message.namespace, limits);
            checkRevision(message.revision, "revision");
            if ("durable" in message) {
                checkRevision(message.durable, "durable");
            }
            if ("requests" in message) {
                checkRequests(message.requests, "requests", limits);
            }
            if (("changes" in message) === ("snapshot" in message)) {
                fail("welcome must have exactly one of changes and snapshot");
            }
            if ("changes" in message) {
                checkChanges(message.changes, "changes", limits);
            }
            else {
                checkJson(message.snapshot, "snapshot", limits.maxDepth);
                if (!isPlainObject(message.snapshot)) {
                    fail("snapshot must be an object");
                }
            }
            return;
        case "changes":
            checkKeys(message, "changes", ["type", "changes"]);
            checkChanges(message.changes, "changes", limits);
            return;
        case "durable":
            checkKeys(message, "durable", ["type", "revision"]);
            checkRevision(message.revision, "revision");
            return;
        case "change":
            checkKeys(message, "change", ["type", "change"]);
            checkChange(message.change, "change", limits, false);
            return;
        case "ack":
            checkKeys(message, "ack", ["type", "id", "result"], ["revision", "value", "reason", "code"]);
            checkString(message.id, "id", limits.maxIdLength);
            if (message.result === "applied") {
                checkKeys(message, "ack applied", ["type", "id", "result", "revision"]);
                checkRevision(message.revision, "revision", 1);
            }
            else if (message.result === "adjusted") {
                checkKeys(message, "ack adjusted", ["type", "id", "result", "revision", "value"]);
                checkRevision(message.revision, "revision", 1);
                checkJson(message.value, "value", limits.maxDepth);
            }
            else if (message.result === "rejected") {
                checkKeys(message, "ack rejected", ["type", "id", "result", "reason"], ["code"]);
                checkString(message.reason, "reason", limits.maxReasonLength);
                if (message.code !== undefined) {
                    checkCode(message.code, "code");
                }
            }
            else if (message.result === "requested" || message.result === "passed") {
                checkKeys(message, `ack ${message.result}`, ["type", "id", "result"]);
            }
            else {
                fail("result must be one of applied, adjusted, rejected, requested, passed");
            }
            return;
        case "requested":
            checkKeys(message, "requested", ["type", "request"]);
            checkRequest(message.request, "request", limits);
            return;
        case "decided":
            checkKeys(message, "decided", ["type", "id", "status", "decidedAt"], ["code", "note"]);
            checkString(message.id, "id", limits.maxIdLength);
            if (message.status === "pending" || !REQUEST_STATUSES.includes(message.status as RequestStatus)) {
                fail(`status must be one of ${REQUEST_STATUSES.filter((status) => status !== "pending").join(", ")}`);
            }
            checkTime(message.decidedAt, "decidedAt");
            if ("code" in message) {
                checkCode(message.code, "code");
            }
            if ("note" in message) {
                checkString(message.note, "note", limits.maxReasonLength, true);
            }
            return;
        case "undo":
        case "redo":
            checkKeys(message, message.type, ["type"]);
            return;
        case "approve":
        case "withdraw":
            checkKeys(message, message.type, ["type", "id"]);
            checkString(message.id, "id", limits.maxIdLength);
            return;
        case "reject":
            checkKeys(message, "reject", ["type", "id"], ["note"]);
            checkString(message.id, "id", limits.maxIdLength);
            if ("note" in message) {
                checkString(message.note, "note", limits.maxReasonLength, true);
            }
            return;
        case "emit":
            checkKeys(message, "emit", ["type", "name"], ["value"]);
            checkString(message.name, "name", limits.maxIdLength);
            if ("value" in message) {
                checkJson(message.value, "value", limits.maxDepth);
            }
            return;
        case "read":
            checkKeys(message, "read", ["type", "rid", "path"], ["from", "count"]);
            checkRid(message.rid);
            if (typeof message.path !== "string" || message.path.length > limits.maxPathLength || !isSyncPath(message.path)) {
                fail("path must be a sync path");
            }
            if ("from" in message) {
                checkString(message.from, "from", limits.maxIdLength);
            }
            if ("count" in message && (typeof message.count !== "number" || !Number.isInteger(message.count) || message.count < 1 || message.count > MAX_READ_COUNT)) {
                fail(`count must be a whole number from 1 to ${MAX_READ_COUNT}`);
            }
            return;
        case "bytes":
            checkKeys(message, "bytes", ["type", "rid", "values", "done"], ["error"]);
            checkRid(message.rid);
            if (!Array.isArray(message.values)) {
                fail("values must be an array");
            }
            for (const entry of message.values as unknown[]) {
                if (!isPlainObject(entry)) {
                    fail("a value must be an object");
                }
                const shaped = entry as Shape;
                checkKeys(shaped, "a value", ["path", "bytes"], ["prefix"]);
                if (typeof shaped.path !== "string" || shaped.path.length > limits.maxPathLength || !isSyncPath(shaped.path)) {
                    fail("a value's path must be a sync path");
                }
                if (!(shaped.bytes instanceof Uint8Array)) {
                    fail("a value's bytes must be bytes");
                }
                if ("prefix" in shaped) {
                    checkString(shaped.prefix, "prefix", 16);
                }
            }
            if (typeof message.done !== "boolean") {
                fail("done must be true or false");
            }
            if ("error" in message) {
                checkString(message.error, "error", limits.maxReasonLength);
            }
            return;
        case "error":
            checkKeys(message, "error", ["type", "code", "message"]);
            checkString(message.code, "code", limits.maxIdLength);
            checkString(message.message, "message", limits.maxReasonLength, true);
            return;
        default:
            fail(typeof message.type === "string" ? `unknown type "${message.type}"` : "type must be a string");
    }
};

const refuse = (code: SyncErrorCode, message: string): ParseResult => ({
    ok: false,
    error: { type: "error", code, message }
});

/**
 * Parses and checks a sync message. A string is parsed as JSON; anything else is checked as the parsed message (a
 * postMessage payload). Each message type has a fixed set of keys: an unknown type or key, a wrong shape, a path that
 * is not a sync path, a value that is not JSON or goes past a limit is refused with an error message to send back.
 * @param input - the message JSON, or the parsed message
 * @param limits - bounds to use in place of DEFAULT_SYNC_LIMITS
 */
export const parseMessage = (input: unknown, limits: Partial<SyncLimits> = {}): ParseResult => {
    const bounds: SyncLimits = { ...DEFAULT_SYNC_LIMITS, ...limits };
    let message: unknown = input;
    if (typeof input === "string") {
        if (input.length > bounds.maxMessageSize) {
            return refuse("too-large", `the message is longer than ${bounds.maxMessageSize}`);
        }
        try {
            message = JSON.parse(input);
        }
        catch {
            return refuse("invalid-json", "the message is not JSON");
        }
    }
    if (typeof input !== "string" && isPlainObject(message) && JSON.stringify(message).length > bounds.maxMessageSize) {
        return refuse("too-large", `the message is longer than ${bounds.maxMessageSize}`);
    }
    return validateMessage(message, bounds);
};

/**
 * Checks a message that is already an object, as `parseMessage` does, without measuring it: the sync wire decodes one
 * from bytes it measured (docs/design/statenet-wire-format.md, W2)
 */
export const validateMessage = (message: unknown, limits: Partial<SyncLimits> = {}): ParseResult => {
    const bounds: SyncLimits = { ...DEFAULT_SYNC_LIMITS, ...limits };
    if (!isPlainObject(message)) {
        return refuse("invalid-message", "the message must be an object");
    }
    try {
        checkMessage(message, bounds);
    }
    catch (error) {
        if (error instanceof Invalid) {
            return refuse("invalid-message", error.message);
        }
        throw error;
    }
    return { ok: true, message: message as unknown as SyncMessage };
};
