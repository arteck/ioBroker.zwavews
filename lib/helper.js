const utils = require("./utils");
const constant = require("./constants");
const { ChannelDetector } = require('@iobroker/type-detector');

const DETECTABLE_COMMAND_CLASSES = new Set([37, 38, 48, 49, 50, 67, 128]);

class TypeDetectionReadError extends Error {
    constructor(error) {
        super(`Cannot read object for type detection: ${error}`, { cause: error });
    }
}

function sameValueId(a, b) {
    return !!a && !!b && a.commandClass === b.commandClass &&
        (a.endpoint ?? 0) === (b.endpoint ?? 0) &&
        a.property === b.property && a.propertyKey === b.propertyKey;
}

function hasValueMetadata(value) {
    const metadata = { ...value, ...value?.metadata };
    return typeof metadata.type === 'string' &&
        typeof metadata.readable === 'boolean' && typeof metadata.writeable === 'boolean';
}

function eventInitialCommon(common) {
    return Object.fromEntries(
        ['role', 'type', 'read', 'write', 'unit', 'min', 'max', 'def', 'desc', 'states']
            .map(key => [key, common[key] ?? null]),
    );
}

function getValueRole(value, metadata, type) {
    if (type !== 'number' || metadata.writeable === true || metadata.readable === false) {
        return undefined;
    }

    if (value.commandClass === 128 && value.property === 'level') {
        return 'value.battery';
    }
    if (value.commandClass === 49) {
        const roles = {
            'air temperature': 'value.temperature',
            humidity: 'value.humidity',
            illuminance: 'value.brightness',
            power: 'value.power',
            pressure: 'value.pressure',
        };
        return roles[String(value.propertyName ?? value.property ?? '').toLowerCase()];
    }
    if (value.commandClass === 50 && value.property === 'value') {
        const key = String(value.propertyKeyName ?? '').toLowerCase();
        if (!key.startsWith('electric_') || key.includes('produced') || key.includes('export')) {
            return undefined;
        }
        return {
            W: 'value.power',
            A: 'value.current',
            V: 'value.voltage',
            kWh: 'value.energy.consumed',
            Wh: 'value.energy.consumed',
        }[metadata.unit];
    }
    return undefined;
}

function summarizeCommandClasses(values) {
    const classes = new Map();
    for (const value of values) {
        if (!value || !Number.isInteger(value.commandClass)) {
            continue;
        }
        const endpoint = Number.isInteger(value.endpoint) ? value.endpoint : 0;
        const key = `${endpoint}:${value.commandClass}`;
        if (!classes.has(key)) {
            classes.set(key, {
                endpoint,
                id: value.commandClass,
                name: value.commandClassName ?? '',
            });
        }
    }
    return [...classes.values()].sort((a, b) => a.endpoint - b.endpoint || a.id - b.id);
}

function getDeviceClassKey(deviceClass) {
    if (typeof deviceClass?.generic === 'object') {
        return deviceClass.generic.key;
    }
    return deviceClass?.generic;
}

function getDeviceSpecificKey(deviceClass) {
    if (typeof deviceClass?.specific === 'object') {
        return deviceClass.specific.key;
    }
    return deviceClass?.specific;
}

function getEndpointDeviceClass(node, value) {
    const endpoint = value.endpoint ?? 0;
    return node?.endpoints?.find?.(entry => entry.index === endpoint)?.deviceClass ?? node?.deviceClass;
}

function isShutterValue(value, node) {
    const deviceClass = getEndpointDeviceClass(node, value);
    const genericClass = getDeviceClassKey(deviceClass);
    const specificClass = getDeviceSpecificKey(deviceClass);
    const switchType = value.ccSpecific?.switchType ?? value.metadata?.ccSpecific?.switchType;
    return value.commandClass === 38 &&
        ((genericClass === 17 && [6, 7, 8].includes(specificClass)) || switchType === 3);
}

function getManagedValueRole(value, metadata, type, node) {
    const sensorRole = getValueRole(value, metadata, type);
    if (sensorRole) {
        return sensorRole;
    }

    if (isShutterValue(value, node)) {
        if (value.property === 'currentValue') {
            return 'value.blind';
        }
        if (value.property === 'targetValue' && metadata.writeable === true) {
            return 'level.blind';
        }
    }

    const deviceClass = getEndpointDeviceClass(node, value);
    const genericClass = getDeviceClassKey(deviceClass);
    const specificClass = getDeviceSpecificKey(deviceClass);
    if (genericClass === 17 && specificClass === 1 &&
        value.commandClass === 38 &&
        (value.property === 'currentValue' ||
            (value.property === 'targetValue' && metadata.writeable === true))) {
        return value.property === 'targetValue' ? 'level.dimmer' : 'value.dimmer';
    }
    return undefined;
}

/*
options:
write //set common write variable to true
forceIndex //instead of trying to find names for array entries, use the index as the name
channelName //set name of the root channel
preferedArrayName //set key to use this as an array entry name
autoCast (true false) // make JSON.parse to parse numbers correctly
descriptions: Object of names for state keys
*/
/**
 * Helper class for creating and managing ioBroker objects and states from ZWave data.
 */
class Helper {
    /**
     * Creates a new Helper instance.
     *
     * @param {object} adapter - The ioBroker adapter instance.
     * @param {object} [alreadyCreatedObjects] - Cache of already created object paths.
     */
    constructor(adapter, alreadyCreatedObjects = {}) {
        this.adapter = adapter;
        this.alreadyCreatedObjects = alreadyCreatedObjects;

    }

    /**
     * Normalises any value to a valid ioBroker common.type string.
     * Valid types: "number" | "string" | "boolean" | "array" | "object" | "mixed" | "file"
     *
     * @param {*} value - The raw value whose type should be determined.
     * @param {string} [hint] - An optional type hint (e.g. from metadata.type).
     * @returns {string} A valid ioBroker type string.
     */
    normalizeType(value, hint) {
        const VALID = new Set(["number", "string", "boolean", "array", "object", "mixed", "file"]);
        if (hint && VALID.has(hint)) {
            return hint;
        }
        if (Array.isArray(value)) {
            return "array";
        }
        const t = typeof value;
        if (t === "number") {
            return "number";
        }
        if (t === "boolean") {
            return "boolean";
        }
        // strings are stored as "mixed" to allow numeric/bool changes later
        return "mixed";
    }

    /**
     * Creates a ZWave node device and all its value states in ioBroker.
     *
     * @param {string|number} nodeIdOriginal - The original node ID as received from the ZWave driver.
     * @param {object} element - The node data object containing values, name and device config.
     */
    async createNode(nodeIdOriginal, element, valueEvent = false) {
        const nodeId = String(utils.formatNodeId(nodeIdOriginal));
        let deviceCreated = false;
        let detectionStarted = false;
        try {
            if (element == null) {
                this.adapter.log.debug(`Cannot extract NodeId: ${nodeId}`);
                return;
            }

            if (!valueEvent) {
                await this.adapter.setObjectNotExistsAsync(nodeId, {
                    type: 'device',
                    common: {
                        name: element.name ?? element.label,
                        statusStates: {
                            onlineId: `${this.adapter.name}.${this.adapter.instance}.${nodeId}.ready`,
                        },
                    },
                    native: {},
                });

                deviceCreated = true;
                await this.createReadyStatus(nodeId);
            }

            const valuesOnly = element.values ?? null;
            const detectionValues = new Map();
            const {values: _values, ...elementWithoutValues} = element;

            if (!valueEvent) {
                await this.parse(`${nodeId}.info`, elementWithoutValues, { write: false, throwOnError: true });
            }

            if (valuesOnly != null && typeof valuesOnly === "object" && valuesOnly.length > 0) {
                // Meter-Channel einmal pro Node anlegen, falls Meter-Werte vorhanden sind
                const hasMeterValues = valuesOnly.some(v => (v.commandClassName ?? '').toLowerCase() === 'meter');
                if (hasMeterValues) {
                    const meterChannelPath = utils.deleteLastDot(utils.formatObject(`${nodeId}.Meter`));
                    if (!this.alreadyCreatedObjects[meterChannelPath]) {
                        await this.adapter.setObjectNotExistsAsync(meterChannelPath, {
                            type: 'channel',
                            common: {
                                name: 'Meter',
                            },
                            native: {},
                        });
                        this.alreadyCreatedObjects[meterChannelPath] = {};
                    }
                }

                for (const v of valuesOnly) {

                    const commandClassName = v.commandClassName ?? `Notification`;

                    const metadata = { ...v, ...v.metadata };

                    if (constant.noInfoDP.includes(commandClassName) || constant.noInfoDP.includes(v.propertyName)) {
                        continue;
                    }

                    // Meter: propertyKeyName_commandClass_endpoint_propertyKey
                    if (commandClassName.toLowerCase() === 'meter') {
                        if (v.propertyKeyName && typeof v.propertyKeyName === 'string' && v.propertyKeyName.includes('UNKNOWN')) {
                            this.adapter.log.warn(`Node ${nodeIdOriginal}: Unknown propertyKeyName "${v.propertyKeyName}" for ${v.commandClassName}.${v.propertyName}`);
                            continue;
                        }

                        const meterParts = [];
                        if (v.propertyKeyName != null && v.propertyKeyName !== '') {
                            meterParts.push(v.propertyKeyName);
                        } else if (v.propertyName != null && v.propertyName !== '') {
                            meterParts.push(v.propertyName);
                        }
                        meterParts.push(v.commandClass);
                        if (v.endpoint != null && v.endpoint > 0) {
                            meterParts.push(v.endpoint);
                        }
                        if (v.propertyKey != null && v.propertyKey !== '') {
                            meterParts.push(v.propertyKey);
                        }

                        let parsePath = `${nodeId}.Meter.${meterParts.join('_')}`;
                        parsePath = utils.deleteLastDot(utils.formatObject(parsePath));

                        // ab hier DP (Meter-spezifisch)
                        const nam_id = v.label ?? v.propertyName;

                        metadata.value = v.value;
                        const valDp = this.resolveCommandClassValue(metadata) ?? 0;

                        const rawType = metadata.type === "timeout" ? "number" : metadata.type;
                        let typeDp = this.normalizeType(valDp, rawType);

                        if (constant.mixedType.includes(nam_id)) {
                            typeDp = "mixed";
                        }

                        const common = {
                            id: nam_id,
                            name: nam_id,
                            write: metadata.writeable === true,
                            read: metadata.readable ?? (valueEvent ? true : undefined),
                            desc: metadata.label,
                            type: typeDp,
                            min: metadata?.min,
                            max: metadata?.max,
                            def: v.default ?? (typeDp === "boolean" ? false : metadata?.min),
                            unit: metadata?.unit ?? "",
                            role: getManagedValueRole(v, metadata, typeDp, element) ?? this.getRole(valDp, metadata.writeable, parsePath),
                        };

                        if (metadata?.states) {
                            common.states = metadata?.states;
                        }

                        const native = {
                            valueId: {
                                commandClass: v.commandClass,
                                endpoint: v.endpoint,
                                property: v.property
                            }
                        };

                        if (v?.propertyKey !== undefined) {
                            native.valueId.propertyKey = v.propertyKey;
                        }
                        if (valueEvent && !hasValueMetadata(v)) {
                            native.typeDetectorEventInitialCommon = eventInitialCommon(common);
                        }

                        await this.adapter.setObjectNotExistsAsync(parsePath, {
                            type: 'state',
                            common,
                            native,
                        });
                        detectionValues.set(parsePath, { value: v, role: common.role });

                        if (common.write === true) {
                            this.adapter.subscribeStates(parsePath);
                        }

                        if (!valueEvent) {
                            await this.changeState(parsePath, valDp);
                        }

                        this.alreadyCreatedObjects[parsePath] = {};
                        continue;
                    }

                    let parsePath = utils.deleteLastDot(utils.formatObject(`${nodeId}.${commandClassName}`));

                    if (!this.alreadyCreatedObjects[parsePath]) {
                        await this.adapter.setObjectNotExistsAsync(parsePath, {
                            type: 'channel',
                            common: {
                                name: commandClassName,
                            },
                            native: {},
                        });
                        this.alreadyCreatedObjects[parsePath] = {};
                    }

                    parsePath = `${nodeId}.${commandClassName}.${v.propertyName
                        .replace(/[^\p{L}\p{N}\s]/gu, "")
                        .replace(/\s+/g, " ")
                        .trim()}`;

                    const meaningfulKeys = constant.MEANINGFUL_PROPERTY_KEYS[v.commandClassName];
                    if (v?.propertyKeyName && meaningfulKeys && (meaningfulKeys.includes('*') || meaningfulKeys.includes(v.propertyName))) {
                        parsePath = `${parsePath}.${v.propertyKeyName.toLowerCase()
                            .replace(/[^\p{L}\p{N}\s]/gu, "")
                            .replace(/\s+/g, " ")
                            .trim()}`;
                    }

                    if (this.isObject(v.value)) {   // da gibts ein object mit value
                        parsePath = `${parsePath}_value`;
                    }

                    // mehr als 1 endpoint behandeln
                    if (v.endpoint != null && v.endpoint > 0) {
                        parsePath = `${parsePath}_${v.endpoint}`;
                    }

                    parsePath = utils.deleteLastDot(utils.formatObject(parsePath));     // entferne sonderzeichen und blank aus dem namen und letzten dot

                    // ab hier DP

                    const nam_id = v.label ?? v.propertyName;

                    // Überspringe nur read-only States ohne Wert (leere Datenpunkte)
                    // Writeable States (z.B. targetColor) müssen auch ohne initialen Wert existieren
                    // CommandClass Events (z.B. Central Scene) mit metadata.states (KeyPressed, KeyReleased, etc.)
                    // müssen auch ohne Wert und ohne writeable Flag verarbeitet werden
            //        if ((v.value === undefined || v.value === null) && !v.metadata?.writeable && !v.metadata?.states) {
            //           continue;
            //        }

                    metadata.value = v.value; // add value for resolution
                    const valDp = this.resolveCommandClassValue(metadata) ?? 0;

                    const rawType = metadata.type === "timeout" ? "number" : metadata.type;
                    let typeDp = this.normalizeType(valDp, rawType);

                    if (constant.mixedType.includes(nam_id)) {
                        typeDp = "mixed";
                    }

                    const common = {
                        id: nam_id,
                        name: nam_id,
                        write: metadata.writeable === true,
                        read: metadata.readable ?? (valueEvent ? true : undefined),
                        desc: metadata.label,
                        type: typeDp,
                        min: metadata?.min,
                        max: metadata?.max,
                        def: v.default ?? (typeDp === "boolean" ? false : metadata?.min),
                        unit: metadata?.unit ?? "",
                        role: getManagedValueRole(v, metadata, typeDp, element) ?? this.getRole(valDp, metadata.writeable, parsePath),
                    };

                    if (metadata?.states) {
                        common.states = metadata?.states;
                    }

                    const native = {
                        valueId: {
                            commandClass: v.commandClass,
                            endpoint: v.endpoint,
                            property: v.property
                        }
                    };

                    if (v?.propertyKey !== undefined) {
                        native.valueId.propertyKey = v.propertyKey;
                    }
                    if (valueEvent && !hasValueMetadata(v)) {
                        native.typeDetectorEventInitialCommon = eventInitialCommon(common);
                    }

                    await this.adapter.setObjectNotExistsAsync(parsePath, {
                        type: 'state',
                        common,
                        native,
                    });
                    detectionValues.set(parsePath, { value: v, role: common.role });

                    if (common.write === true) {
                        this.adapter.subscribeStates(parsePath);
                    }

                    // A stateless value (Z-Wave JS metadata stateful: false: Central Scene "scene", Scene Activation
                    // "sceneId", the Basic and Multilevel Switch "event") is an event, not a state: it has no value to
                    // restore. Writing it here on every (re)connect wrote the fallback (the minimum: 0 = KeyPressed,
                    // scene 1) and looked like a real event. Only a value notification writes it.
                    if (!valueEvent && metadata.stateful !== false) {
                        await this.changeState(parsePath, valDp);
                    }

                    this.alreadyCreatedObjects[parsePath] = {};
                }
            }
            if (valueEvent) {
                return;
            }
            if (Array.isArray(valuesOnly)) {
                detectionStarted = true;
                await this.updateTypeDetection(nodeId, element, valuesOnly, detectionValues);
            } else {
                await this.adapter.extendObjectAsync(nodeId, { native: { typeDetectorStatus: 'stale' } });
            }
        } catch (error) {
            if (!valueEvent && !detectionStarted) {
                try {
                    if (deviceCreated || await this.adapter.getObjectAsync(nodeId)) {
                        await this.adapter.extendObjectAsync(nodeId, { native: { typeDetectorStatus: 'error' } });
                    }
                } catch (statusError) {
                    this.adapter.log.error(`Cannot mark type detection error for node ${nodeId}: ${statusError}`);
                }
            }
            this.adapter.log.error(`Cannot create node ${nodeIdOriginal} : ${error}`);
            if (valueEvent) {
                throw error;
            }
        }
    }

    async completeEventObject(path, common) {
        const object = await this.readTypeDetectionObject(path);
        const initial = object?.native?.typeDetectorEventInitialCommon;
        if (!initial || !object.common ||
            Object.keys(initial).some(key =>
                JSON.stringify(object.common[key] ?? null) !== JSON.stringify(initial[key] ?? null))) {
            return false;
        }
        const updates = { type: common.type, read: common.read, write: common.write };
        for (const key of ['unit', 'min', 'max', 'def', 'desc', 'states']) {
            if (Object.hasOwn(common, key) &&
                (Object.hasOwn(initial, key) || object.common[key] == null ||
                    (key === 'unit' && object.common[key] === ''))) {
                updates[key] = common[key];
            }
        }
        await this.adapter.extendObjectAsync(path, {
            common: updates,
            native: { typeDetectorEventInitialCommon: null },
        });
        if (common.write === true) {
            this.adapter.subscribeStates(path);
        }
        return updates;
    }

    async createDetectionValue(nodeId, node, value) {
        if (!DETECTABLE_COMMAND_CLASSES.has(value?.commandClass) ||
            typeof value.propertyName !== 'string' || value.property === undefined) {
            return;
        }
        await this.createNode(nodeId, { ...node, values: [{ ...value, value: value.newValue }] }, true);
    }

    async findDetectionValuePaths(nodeId, value) {
        if (!DETECTABLE_COMMAND_CLASSES.has(value?.commandClass) || value.property === undefined) {
            return undefined;
        }
        const existing = await this.readTypeDetectionObjects(nodeId);
        const prefix = `${this.adapter.namespace}.`;
        return Object.entries(existing)
            .filter(([, object]) => object?.type === 'state' && sameValueId(object.native?.valueId, value))
            .map(([id]) => id.slice(prefix.length));
    }

    /**
     * Refreshes detection from the cached node values and the states that already exist.
     * This is used for value/metadata events between complete node interviews.
     */
    async refreshTypeDetection(nodeId, node) {
        const values = Array.isArray(node?.values) ? node.values : null;
        if (!Array.isArray(values)) {
            await this.adapter.extendObjectAsync(nodeId, { native: { typeDetectorStatus: 'stale' } });
            return;
        }

        const existing = await this.readTypeDetectionObjects(nodeId);

        try {
            const detectionValues = new Map();
            let incomplete = false;
            for (const value of values) {
                if (!value || !DETECTABLE_COMMAND_CLASSES.has(value.commandClass)) {
                    continue;
                }
                const matching = Object.entries(existing).find(([, object]) => {
                    if (object?.type !== 'state') {
                        return false;
                    }
                    return sameValueId(object.native?.valueId, value);
                });
                if (!matching) {
                    incomplete = true;
                    continue;
                }
                const [id, object] = matching;
                const path = id.slice(`${this.adapter.namespace}.`.length);
                detectionValues.set(path, { value });
            }
            await this.updateTypeDetection(nodeId, node, values, detectionValues, existing, incomplete);
        } catch (error) {
            await this.adapter.extendObjectAsync(nodeId, {
                native: { typeDetectorStatus: error instanceof TypeDetectionReadError ? 'read-error' : 'error' },
            });
            throw error;
        }
    }

    async readTypeDetectionObject(id) {
        try {
            return await this.adapter.getObjectAsync(id);
        } catch (error) {
            throw new TypeDetectionReadError(error);
        }
    }

    async readTypeDetectionObjects(nodeId) {
        const deviceId = `${this.adapter.namespace}.${nodeId}`;
        try {
            const existing = await this.adapter.getForeignObjectsAsync(`${deviceId}.*`, 'state');
            if (!existing) {
                throw new Error(`Cannot read states for type detection: ${deviceId}`);
            }
            return existing;
        } catch (error) {
            await this.adapter.extendObjectAsync(nodeId, { native: { typeDetectorStatus: 'read-error' } });
            throw error;
        }
    }

    /**
     * Detects controls from the stored states without mixing Z-Wave endpoints.
     *
     * @param {string} nodeId - Formatted node ID.
     * @param {object} node - Z-Wave node information.
     * @param {Array} values - Z-Wave value definitions.
     * @param {Map} detectionValues - State paths and their source values.
     */
    async updateTypeDetection(nodeId, node, values, detectionValues, storedObjects = undefined, missing = false) {
        const deviceId = `${this.adapter.namespace}.${nodeId}`;
        const existing = storedObjects ?? await this.readTypeDetectionObjects(nodeId);
        try {
            const endpoints = new Map();
            let incomplete = missing;

            for (const [path, entry] of detectionValues) {
                const id = `${this.adapter.namespace}.${path}`;
                const object = existing?.[id];
                const value = entry.value;
                if (!object || object.type !== 'state' || !object.common ||
                    !DETECTABLE_COMMAND_CLASSES.has(value.commandClass)) {
                    incomplete = true;
                    continue;
                }
                const metadata = { ...value, ...value.metadata };
                if (object.native?.typeDetectorEventInitialCommon && hasValueMetadata(value)) {
                    const rawType = metadata.type === 'timeout' ? 'number' : metadata.type;
                    const common = {
                        type: constant.mixedType.includes(value.label ?? value.propertyName)
                            ? 'mixed' : this.normalizeType(value.value ?? value.newValue, rawType),
                        read: metadata.readable,
                        write: metadata.writeable,
                        unit: metadata.unit ?? '',
                    };
                    const defaultValue = metadata.default ??
                        (common.type === 'boolean' ? false : metadata.min);
                    if (defaultValue !== undefined) {
                        common.def = defaultValue;
                    }
                    for (const [source, target] of [
                        ['min', 'min'], ['max', 'max'], ['label', 'desc'], ['states', 'states'],
                    ]) {
                        if (metadata[source] !== undefined) {
                            common[target] = metadata[source];
                        }
                    }
                    const updates = await this.completeEventObject(path, common);
                    if (updates) {
                        Object.assign(object.common, updates);
                        object.native.typeDetectorEventInitialCommon = null;
                    }
                }
                if (metadata.writeable === false && object.common.write === true &&
                    sameValueId(object.native?.valueId, value)) {
                    await this.adapter.extendObjectAsync(path, { common: { write: false } });
                    object.common.write = false;
                }
                if (object.native?.typeDetectorEventInitialCommon ||
                    (value.property === 'targetValue' && typeof metadata.writeable !== 'boolean') ||
                    (typeof metadata.readable === 'boolean' &&
                        (object.common.read ?? true) !== metadata.readable) ||
                    (typeof metadata.writeable === 'boolean' &&
                        object.common.write !== metadata.writeable) ||
                    (['number', 'string', 'boolean', 'array', 'object', 'mixed', 'file', 'timeout']
                        .includes(metadata.type) &&
                        object.common.type !== (constant.mixedType.includes(value.label ?? value.propertyName)
                            ? 'mixed' : this.normalizeType(undefined, metadata.type === 'timeout' ? 'number' : metadata.type))) ||
                    (metadata.unit !== undefined && (object.common.unit ?? '') !== metadata.unit) ||
                    ['min', 'max', 'states'].some(key => metadata[key] !== undefined &&
                        JSON.stringify(object.common[key]) !== JSON.stringify(metadata[key]))) {
                    incomplete = true;
                }
                if (
                    (object.common.read === false &&
                        (object.common.write !== true || ![37, 38, 67].includes(value.commandClass))) ||
                    (object.native?.valueId && !sameValueId(object.native.valueId, value))) {
                    if (object.native?.valueId && !sameValueId(object.native.valueId, value)) {
                        incomplete = true;
                    }
                    continue;
                }

                const managedRole = getManagedValueRole(value, metadata, object.common.type, node);
                const rolePinned = object.native?.typeDetectorRolePinned === true ||
                    object.native?.typeDetectorUserRole === true;
                if (value.commandClass === 38 && value.property === 'restorePrevious' &&
                    object.common.role === 'button.stop.blind') {
                    this.adapter.log.warn(`${id}: restorePrevious is not a stop command; existing role was not changed`);
                }
                // A binary switch on the same endpoint as a multilevel control is not independent.
                if (getDeviceClassKey(getEndpointDeviceClass(node, value)) === 17 &&
                    value.commandClass === 37 && values.some(other =>
                    other?.commandClass === 38 && (other.endpoint ?? 0) === (value.endpoint ?? 0))) {
                    continue;
                }
                if ((value.commandClass === 37 || value.commandClass === 38) &&
                    !['currentValue', 'targetValue'].includes(value.property)) {
                    continue;
                }
                if (value.property === 'targetValue' &&
                    (metadata.writeable !== true || object.common.write !== true)) {
                    continue;
                }
                const endpoint = Number.isInteger(value.endpoint) ? value.endpoint : 0;
                if (!endpoints.has(endpoint)) {
                    endpoints.set(endpoint, {
                        [deviceId]: {
                            _id: deviceId,
                            type: 'device',
                            common: { name: node.name ?? node.label ?? nodeId },
                        },
                    });
                }
                const detectorCommon = { ...object.common };
                if (metadata.writeable === false) {
                    detectorCommon.write = false;
                }
                if (!rolePinned && object.common.role === 'state' && managedRole) {
                    detectorCommon.role = managedRole;
                }
                if (value.commandClass === 37 && value.property === 'currentValue' &&
                    detectorCommon.write !== true && detectorCommon.role === 'switch') {
                    detectorCommon.role = 'sensor.switch';
                }
                const detectorObject = { ...object, common: detectorCommon };
                endpoints.get(endpoint)[id] = detectorObject;
            }

            const detectedEndpoints = [];
            for (const [endpoint, objects] of [...endpoints].sort((a, b) => a[0] - b[0])) {
                const detected = new ChannelDetector().detect({ objects, id: deviceId }) || [];
                const types = [...new Set(detected.map((control) => control.type).filter((type) => type !== 'info'))];
                detectedEndpoints.push({ endpoint, types });
            }
            const typeDetector = [...new Set(detectedEndpoints.flatMap((entry) => entry.types))];
            const commandClasses = summarizeCommandClasses(values);
            const status = values.length === 0 ? 'no-values' : incomplete ? 'stale' : 'ok';
            const device = await this.readTypeDetectionObject(nodeId);
            if (JSON.stringify(device?.native?.typeDetector) !== JSON.stringify(typeDetector) ||
                JSON.stringify(device?.native?.typeDetectorEndpoints) !== JSON.stringify(detectedEndpoints) ||
                JSON.stringify(device?.native?.commandClasses) !== JSON.stringify(commandClasses) ||
                device?.native?.typeDetectorStatus !== status) {
                await this.adapter.extendObjectAsync(nodeId, {
                    native: { typeDetector, typeDetectorEndpoints: detectedEndpoints, commandClasses, typeDetectorStatus: status },
                });
            }
        } catch (error) {
            await this.adapter.extendObjectAsync(nodeId, {
                native: { typeDetectorStatus: error instanceof TypeDetectionReadError ? 'read-error' : 'error' },
            });
            throw error;
        }
    }

    /**
     * Recursively parses an element and creates the corresponding ioBroker objects and states.
     *
     * @param {string} path - The ioBroker object path to write to.
     * @param {*} element - The value or object to parse and persist.
     * @param {object} [options] - Parsing options (e.g. write, channelName, descriptions).
     * @param {boolean} [change] - If true, forces setState instead of setStateChanged.
     */
    async parse(path, element, options = {write: false}, change = false) {
        let parsePath = utils.deleteLastDot(utils.formatObject(path));

        if (element === undefined || element === null) {
            this.adapter.log.error(`Skip undefined value for ${parsePath}`);
            return;
        }

        if (typeof element === "string" || typeof element === "number" || typeof element === "boolean") {
            let valDp = element ?? 0;

            let typeDp = typeof element;

            if (!this.alreadyCreatedObjects[parsePath]) {
                try {
                    let common;
                    if (typeof element === "boolean") {
                        common = {
                            id: parsePath,
                            name: parsePath,
                            role: "switch",
                            type: "boolean",
                            write: options.write,
                            read: true,
                            def: false,
                        };
                    } else {
                        // string or number
                        common = {
                            id: parsePath,
                            name: parsePath,
                            role: this.getRole(element, options.write),
                            type: typeDp,
                            write: options.write,
                            read: true,
                        };
                    }
                    await this.adapter.setObjectNotExistsAsync(parsePath, {
                        type: 'state',
                        common,
                        native: {},
                    });

                    if (common.write === true) {
                        this.adapter.subscribeStates(parsePath);
                    }

                    this.alreadyCreatedObjects[parsePath] = {};
                } catch (error) {
                    this.adapter.log.error(`parse error ${parsePath}`);
                    this.adapter.log.error(error);
                    if (options.throwOnError) {
                        throw error;
                    }
                }
            }

            await this.changeState(parsePath, valDp, change);

            return;
        }

        const channelName = utils.getLastSegment(parsePath);

        if (!this.alreadyCreatedObjects[parsePath]) {
            try {
                await this.adapter.setObjectNotExistsAsync(parsePath, {
                    type: "channel",
                    common: {
                        name: channelName || ""
                    },
                    native: {},
                });

                this.alreadyCreatedObjects[parsePath] = {};
            } catch (error) {
                this.adapter.log.error(`parse error ${parsePath}`);
                this.adapter.log.error(error);
                if (options.throwOnError) {
                    throw error;
                }
            }
        }

        if (Array.isArray(element)) {
            await this.extractArray(element, "", parsePath, options, change);
            return;
        }

        // ------------------------           info schleife

        const hasName2 = "name" in (element ?? {});
        if (!hasName2 && this.isObject(element)) {
            element.name = "";

        }

        for (const key of Object.keys(element)) {
            // Normalize camelCase to snake_case to match propertyKeyName convention in createNode()
            const normalizedKey = key.replace(/([A-Z])/g, '_$1').toLowerCase();
            let fullPath = utils.formatObject(`${parsePath}.${normalizedKey}`);
            let valDP = element[key];

            if (Array.isArray(valDP)) {
                try {
                    if (!constant.noInfoDP.includes(key)) {
                        await this.extractArray(element, key, parsePath, options, change);
                    }
                } catch (error) {
                    this.adapter.log.error(`extractArray ${error}`);
                    if (options.throwOnError) {
                        throw error;
                    }
                }
                continue;
            }

            // überspringe bestimmte DP Namen
            if (constant.noInfoDP.includes(key)) {
                continue;
            }

            const isObj = this.isObject(valDP);

            if (isObj) {
                if (Object.keys(valDP).length > 0) {
                    // FIX: options-Objekt nicht mutieren – Spread-Kopie verwenden
                    await this.parse(fullPath, valDP, {...options, write: false}, change);
                }
                continue;
            }

            switch (key) {
                case "ready":
                    fullPath = fullPath.replace(".info.", ".");
                    break;
                case "status":
                    fullPath = fullPath.replace(".info.", ".");
                    if (utils.isNumeric(valDP)) {
                        valDP = utils.getStatusText(valDP);
                    }
                    break;
                default:
                    break;
            }

            let createdNow = false;
            if (!this.alreadyCreatedObjects[fullPath]) {
                const objectName = options.descriptions?.[key] || key;
                let typeDp = this.normalizeType(valDP);

                if (constant.mixedType.includes(key)) {
                    typeDp = "mixed";
                }

                fullPath = utils.deleteLastDot(fullPath);

                if (fullPath.endsWith(".name") && (valDP == null || valDP === '')) {
                    // do nothing
                } else {
                    const common = {
                        id: objectName,
                        name: objectName,
                        role: this.getRole(valDP, options, key),
                        type: typeDp,
                        write: options.write,
                        read: true,
                    };

                    await this.adapter.setObjectNotExistsAsync(fullPath, {
                        type: 'state',
                        common,
                        native: {},
                    });

                    if (options.write === true) {
                        this.adapter.subscribeStates(fullPath);
                    }

                    this.alreadyCreatedObjects[fullPath] = {};
                    createdNow = true;
                }
            }

            if (this.alreadyCreatedObjects[fullPath]) {
                try {
                    await this.changeState(fullPath, valDP, change);

                    if (createdNow && valDP !== undefined && fullPath.endsWith('ready')) {
                        const statusVal = element['status'];
                        if (utils.isNumeric(statusVal) && statusVal === 3) {
                            await this.changeState(fullPath, false);
                        }
                    }
                } catch (err) {
                    this.adapter.log.warn(`ERROR ${valDP} ${JSON.stringify(err)}`);
                    if (options.throwOnError) {
                        throw err;
                    }
                }
            }
        }
    }


    /**
     * Checks whether a value is a non-null object.
     *
     * @param {*} value - The value to check.
     * @returns {boolean}
     */
    isObject(value) {
        return value !== null && typeof value === "object";
    }

    /**
     * Extracts and processes an array from an element, creating ioBroker objects for each entry.
     *
     * @param {object|Array} element - The element containing the array, or the array itself.
     * @param {string} key - The key of the array within the element, or empty string if element is the array.
     * @param {string} path - The ioBroker base path to write to.
     * @param {object} options - Parsing options forwarded to the parse method.
     * @param {boolean} [change] - If true, force state updates for array items.
     */
    async extractArray(element, key, path, options, change = false) {
        try {
            const array = key ? element[key] : element;

            for (let i = 0; i < array.length; i++) {
                const arrayElement = array[i];

                if (typeof arrayElement === "string") {
                    const segKey = (key === undefined || key === "") ? arrayElement : key;
                    await this.parse(
                        `${path}.${segKey}`,
                        arrayElement,
                        options,
                        change,
                    );
                    continue;
                }

                await this.parse(`${path}.${key}`, arrayElement, options, change);
            }
        } catch (error) {
            this.adapter.log.error(`Cannot extract array ${path}`);
            if (options.throwOnError) {
                throw error;
            }
        }
    }

    /**
     * Determines the ioBroker role string for a datapoint based on its value and metadata.
     *
     * @param {*} element - The value or metadata object to derive the role from.
     * @param {object|boolean} options - Parsing options or write flag.
     * @param {string} [dpName] - The datapoint name used to detect time-based roles.
     * @returns {string} The ioBroker role string (e.g. "state", "switch", "text").
     */
    getRole(element, options, dpName) {
        // const write = options.write;
        const hasStates = element && typeof element === "object" && element.states !== undefined;


        if (constant.timeKey.includes(dpName)) {
            // check ob es sich um ein timestamp handelt
            return "value.time";
        }

        if (hasStates) {
            if (element.type === "boolean") {
                delete element.states;
                return "button";
            }
            return "switch";
        }

        if (typeof element === "string") {
            return "text";
        }

        if (typeof element === "boolean") {
            return "switch";
        }


        return "state";
    }

    /**
     * Resolves and normalises the value from a ZWave command class metadata object.
     *
     * @param {object} element - The metadata object containing type, value, min, writeable and readable fields.
     * @returns {*} The resolved and normalised value ready for use as an ioBroker state value.
     */
    resolveCommandClassValue(element) {
        const type = element.type;

        if (!type) {
            return element.value ?? 0;
        }

        if (type === "any" || type === "color") {
            element.type = "mixed";
            return typeof element.value === "object"
                ? JSON.stringify(element.value)
                : element.value;
        }

        if (type.includes("string")) {
            element.type = "mixed";
            if (element.writeable === false) {
                let v = element.value ?? element.min ?? 0;
                if (Array.isArray(v) && v.length) {
                    v = JSON.stringify(v);
                }
                return v;
            }
            return element.value ?? element.min ?? 0;
        }

        if (type.includes("buffer")) {
            element.type = "mixed";
            if (element.writeable === false) {
                let v = element.value ?? element.min ?? 0;
                if (Array.isArray(v) && v.length) {
                    v = v[0];
                }
                return v;
            }
            return element.value ?? element.min ?? 0;
        }

        if (type === "duration") {
            element.type = "mixed";
            let v = element.value ?? element.min ?? 0;
            if (typeof v === "object") {
                if (v?.unit) {
                    element.unit = v.unit;
                }
                v = 0;
            }
            return v;
        }

        if (type === "number") {
            if (element.value != null) {
                return utils.isNumeric(element.value) ? element.value : 0;
            }
            return element.min ?? 0;
        }

        return element.readable === false
            ? false
            : (element.value ?? (type === "boolean" ? false : (element.min ?? 0)));
    }


    /**
     * Creates the ready and status state objects directly on the node device.
     *
     * @param {string} nodeId - The formatted node ID used as the ioBroker object path prefix.
     */
    async createReadyStatus(nodeId) {
        // extendObjectAsync statt setObjectNotExistsAsync verwenden, damit bestehende
        // Objekte aus älteren Adapter-Versionen (ohne common.type) korrigiert werden.
        await this.adapter.extendObjectAsync(`${nodeId}.ready`, {
            type: 'state',
            common: {
                id: 'ready',
                name: 'ready',
                role: 'indicator.reachable',
                type: 'boolean',
                write: false,
                read: true,
                def: false,
            },
            native: {},
        });

        await this.adapter.extendObjectAsync(`${nodeId}.status`, {
            type: 'state',
            common: {
                id: 'status',
                name: 'status',
                role: 'state',
                type: 'string',
                write: false,
                read: true,
            },
            native: {},
        });

        await this.adapter.extendObjectAsync(`${nodeId}.reInterview`, {
            type: 'state',
            common: {
                id: 'reInterview',
                name: 'Re-Interview',
                role: 'button',
                type: 'boolean',
                write: true,
                read: true,
                def: false,
            },
            native: {},
        });
    }

    /**
     * Updates the name or description of an existing ioBroker device object.
     *
     * @param {string} nodeId - The ioBroker object ID of the device to update.
     * @param {object} element - The element containing the new name, productLabel, manufacturer or desc.
     * @param {boolean} [nameChange] - If true, updates the common name; otherwise updates the description.
     */
    async updateDevice(nodeId, element, nameChange = true) {
        const obj = await this.adapter.getObjectAsync(nodeId);
        if (!obj) {
            return;
        }

        obj.common = obj.common ?? {};

        if (nameChange) {
            const newName = element.name || element.productLabel || element.manufacturer || element.newValue;
            if (newName !== undefined && obj.common.name !== newName) {
                obj.common.name = newName;
                await this.adapter.setObjectAsync(nodeId, obj);
            }
        } else {
            const newDesc = element.desc;
            if (newDesc !== undefined) {
                obj.common.desc = newDesc;
                await this.adapter.setObjectAsync(nodeId, obj);
            }
        }
    }

    /**
     * Sets or conditionally updates an ioBroker state value.
     *
     * @param {string} path - The ioBroker state ID to set.
     * @param {*} value - The value to write to the state.
     * @param {boolean} [change] - If true, uses setState (unconditional); otherwise uses setStateChanged.
     */
    async changeState(path, value, change = false) {
        if (change) {
            await this.adapter.setStateAsync(path, value, true);
        } else {
            await this.adapter.setStateChangedAsync(path, value, true);
        }
    }

}

module.exports = {
    Helper: Helper,
};
