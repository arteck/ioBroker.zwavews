'use strict';

const assert = require('assert');
const { describe, it, afterEach } = require('mocha');
const { Helper } = require('../../lib/helper');

/**
 * @typedef {{commandClass: number, commandClassName: string, endpoint: number,
 * property: string | number, propertyName: string, type?: string, readable?: boolean,
 * writeable?: boolean, min?: number, max?: number, label?: string, unit?: string,
 * value?: unknown, metadata?: Record<string, unknown>}} FixtureValue
 */

/** @returns {{values: FixtureValue[], [key: string]: unknown}} */
function shutterFixture() {
    return structuredClone(require('../jsons/rollo-node_5.json'));
}

function createAdapter() {
    const objects = {};
    const writes = [];
    /** @type {string[]} */
    const subscriptions = [];
    return {
        namespace: 'zwavews.0',
        name: 'zwavews',
        instance: 0,
        objects,
        writes,
        subscriptions,
        log: {
            info() {},
            warn() {},
            /** @returns {void} */
            error(message) {
                throw new Error(message);
            },
            debug() {},
        },
        async setObjectNotExistsAsync(id, object) {
            if (!objects[id]) {
                objects[id] = structuredClone(object);
            }
        },
        async extendObjectAsync(id, object) {
            writes.push({ id, object: structuredClone(object) });
            const existing = objects[id] ?? {};
            objects[id] = {
                ...existing,
                ...object,
                common: { ...existing.common, ...object.common },
                native: { ...existing.native, ...object.native },
            };
        },
        async getObjectAsync(id) {
            return objects[id] ?? null;
        },
        async getForeignObjectsAsync(pattern) {
            const prefix = pattern.slice(0, -1);
            return Object.fromEntries(Object.entries(objects)
                .filter(([id, object]) => `${this.namespace}.${id}`.startsWith(prefix) && object.type === 'state')
                .map(([id, object]) => {
                    const fullId = `${this.namespace}.${id}`;
                    return [fullId, { ...structuredClone(object), _id: fullId }];
                }));
        },
        async setStateAsync() {},
        async setStateChangedAsync() {},
        subscribeStates(id) { subscriptions.push(id); },
    };
}

function switchValue(endpoint) {
    return {
        commandClass: 37,
        commandClassName: 'Binary Switch',
        endpoint,
        property: 'targetValue',
        propertyName: 'targetValue',
        type: 'boolean',
        readable: true,
        writeable: true,
        value: false,
    };
}

describe('Z-Wave type detector', () => {
    it('detects actual states per endpoint and stores only command-class metadata', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        const node = {
            name: 'Test',
            deviceClass: { generic: 16 },
            values: [
                switchValue(1),
                switchValue(2),
                {
                    commandClass: 49,
                    commandClassName: 'Multilevel Sensor',
                    endpoint: 1,
                    property: 'Air temperature',
                    propertyName: 'Air temperature',
                    type: 'number',
                    unit: '°C',
                    readable: true,
                    writeable: false,
                    value: 21,
                },
                {
                    commandClass: 99,
                    commandClassName: 'User Code',
                    endpoint: 0,
                    property: 'userCode',
                    propertyName: 'userCode',
                    type: 'string',
                    value: 'private-test-value',
                },
            ],
        };

        await helper.createNode(5, node);

        const device = adapter.objects.nodeID_005;
        assert.deepStrictEqual(device.native.typeDetectorEndpoints, [
            { endpoint: 1, types: ['socket', 'temperature'] },
            { endpoint: 2, types: ['socket'] },
        ]);
        assert.deepStrictEqual(device.native.typeDetector, ['socket', 'temperature']);
        assert.strictEqual(adapter.objects['nodeID_005.Multilevel_Sensor.Air_temperature_1'].common.role, 'value.temperature');
        assert.ok(device.native.commandClasses.some((entry) => entry.id === 99));
        assert.ok(!JSON.stringify(device.native).includes('private-test-value'));
    });

    it('detects generic sensor states without changing existing roles', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        const genericPath = 'nodeID_005.Multilevel_Sensor.Air_temperature_1';
        const customPath = 'nodeID_005.Multilevel_Sensor.Humidity_1';
        adapter.objects[genericPath] = {
            type: 'state',
            common: { name: 'temperature', role: 'state', type: 'number', read: true, write: false },
            native: {},
        };
        adapter.objects[customPath] = {
            type: 'state',
            common: { name: 'humidity', role: 'value.custom', type: 'number', read: true, write: false },
            native: {},
        };
        const sensor = (name, unit) => ({
            commandClass: 49,
            commandClassName: 'Multilevel Sensor',
            endpoint: 1,
            property: name,
            propertyName: name,
            metadata: { type: 'number', unit, readable: true, writeable: false },
            value: 20,
        });

        await helper.createNode(5, { name: 'Sensor', values: [sensor('Air temperature', '°C'), sensor('Humidity', '%')] });

        assert.strictEqual(adapter.objects[genericPath].common.role, 'state');
        assert.strictEqual(adapter.objects[customPath].common.role, 'value.custom');
        assert.ok(adapter.objects.nodeID_005.native.typeDetector.includes('temperature'));
    });

    it('refreshes classifications when node values change', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};

        await helper.createNode(5, { name: 'Switch', values: [switchValue(1), switchValue(2)] });
        await helper.createNode(5, { name: 'Switch', values: [switchValue(2)] });

        assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetectorEndpoints, [
            { endpoint: 2, types: ['socket'] },
        ]);
    });

    it('refreshes detection from cached values and marks empty value lists', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};

        await helper.createNode(5, { name: 'Switch', values: [switchValue(1), switchValue(2)] });
        await helper.refreshTypeDetection('nodeID_005', {
            name: 'Switch',
            values: [{
                ...switchValue(2),
                value: false,
            }],
        });

        assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetectorEndpoints, [
            { endpoint: 2, types: ['socket'] },
        ]);
        assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'ok');

        await helper.createNode(5, { name: 'Switch', values: [] });
        assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'no-values');
    });

    it('marks state-reading failures and preserves existing detection fields', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};

        await helper.createNode(5, { name: 'Switch', values: [switchValue(1)] });
        const previous = structuredClone(adapter.objects.nodeID_005.native);
        adapter.getForeignObjectsAsync = async () => {
            throw new Error('read failed');
        };

        await assert.rejects(
            () => helper.refreshTypeDetection('nodeID_005', { name: 'Switch', values: [switchValue(1)] }),
            /read failed/,
        );
        assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'read-error');
        assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetector, previous.typeDetector);
    });

    it('marks full-node creation failures without replacing previous detection', async () => {
        const adapter = createAdapter();
        const errors = [];
        adapter.log.error = message => errors.push(String(message));
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        const node = shutterFixture();
        node.values = node.values.filter(value => value.commandClass === 38);
        await helper.createNode(5, node);
        const previous = structuredClone(adapter.objects.nodeID_005.native);
        const setObject = adapter.setObjectNotExistsAsync;
        adapter.setObjectNotExistsAsync = async (id, object) => {
            if (id === 'nodeID_005.Multilevel_Switch.targetValue') {
                throw new Error('state creation failed');
            }
            return setObject(id, object);
        };
        await helper.createNode(5, node);
        assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'error');
        assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetector, previous.typeDetector);
        assert.deepStrictEqual(adapter.objects.nodeID_005.native.commandClasses, previous.commandClasses);
        assert.ok(errors.some(message => message.includes('state creation failed')));

        adapter.setObjectNotExistsAsync = setObject;
        await helper.createNode(5, node);
        adapter.setObjectNotExistsAsync = async (id, object) => {
            if (id === 'nodeID_005') {
                throw new Error('device creation failed');
            }
            return setObject(id, object);
        };
        await helper.createNode(5, node);
        assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'error');
        assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetector, previous.typeDetector);
        assert.ok(errors.some(message => message.includes('device creation failed')));

        adapter.setObjectNotExistsAsync = setObject;
        adapter.getForeignObjectsAsync = async () => { throw new Error('read failed'); };
        await helper.createNode(5, node);
        assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'read-error');
        assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetector, previous.typeDetector);
    });

    it('logs a failure to record a full-node creation error', async () => {
        const adapter = createAdapter();
        const errors = [];
        adapter.log.error = message => errors.push(String(message));
        const helper = new Helper(adapter);
        helper.parse = async () => { throw new Error('creation failed'); };
        const extend = adapter.extendObjectAsync;
        adapter.extendObjectAsync = async (id, object) => {
            if (object.native?.typeDetectorStatus === 'error') {
                throw new Error('status write failed');
            }
            return extend(id, object);
        };
        await helper.createNode(5, shutterFixture());
        assert.ok(errors.some(message => message.includes('status write failed')));
        assert.ok(errors.some(message => message.includes('creation failed')));
    });

    it('marks full-node info parsing failures and retries failed channels', async () => {
        const adapter = createAdapter();
        const errors = [];
        adapter.log.error = message => errors.push(String(message));
        const helper = new Helper(adapter);
        const node = shutterFixture();
        node.values = node.values.filter(value => value.commandClass === 38);
        await helper.createNode(5, node);
        const previous = structuredClone(adapter.objects.nodeID_005.native.typeDetector);
        helper.alreadyCreatedObjects = {};
        const setObject = adapter.setObjectNotExistsAsync;
        adapter.setObjectNotExistsAsync = async (id, object) => {
            if (id === 'nodeID_005.info') {
                throw new Error('info channel failed');
            }
            return setObject(id, object);
        };
        await helper.createNode(5, node);
        assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'error');
        assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetector, previous);
        assert.ok(errors.some(message => message.includes('info channel failed')));
        adapter.setObjectNotExistsAsync = setObject;
        await helper.createNode(5, node);
        assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'ok');
    });

    it('treats a fixture target with false or unknown write permission as read-only', async () => {
        for (const permission of [false, undefined]) {
            const adapter = createAdapter();
            const helper = new Helper(adapter);
            helper.parse = async () => {};
            const node = shutterFixture();
            node.values = node.values.filter(value => value.commandClass === 38 &&
                ['currentValue', 'targetValue'].includes(String(value.property)));
            const target = node.values.find(value => value.property === 'targetValue');
            assert.ok(target);
            target.writeable = permission;
            await helper.createNode(5, node);
            const path = 'nodeID_005.Multilevel_Switch.targetValue';
            assert.strictEqual(adapter.objects[path].common.write, false);
            assert.notStrictEqual(adapter.objects[path].common.role, 'level.blind');
            assert.ok(!adapter.subscriptions.includes(path));
            assert.ok(!adapter.objects.nodeID_005.native.typeDetector.includes('blind'));
            if (permission === undefined) {
                assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'stale');
            }
        }
    });

    it('corrects an existing read-only fixture target without changing its role', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        const node = shutterFixture();
        node.values = node.values.filter(value => value.commandClass === 38 &&
            ['currentValue', 'targetValue'].includes(String(value.property)));
        await helper.createNode(5, node);
        const path = 'nodeID_005.Multilevel_Switch.targetValue';
        const role = adapter.objects[path].common.role;
        const target = node.values.find(value => value.property === 'targetValue');
        assert.ok(target);
        target.writeable = false;
        adapter.subscriptions.length = 0;
        await helper.createNode(5, node);
        assert.strictEqual(adapter.objects[path].common.write, false);
        assert.strictEqual(adapter.objects[path].common.role, role);
        assert.ok(!adapter.subscriptions.includes(path));
        assert.ok(!adapter.objects.nodeID_005.native.typeDetector.includes('blind'));
    });

    it('does not classify a read-only binary fixture target or its current value as a socket', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        const fixture = structuredClone(require('../jsons/node_100.json'));
        const node = {
            ...fixture,
            values: fixture.values.filter(value => value.commandClass === 37 && value.endpoint === 1 &&
                ['currentValue', 'targetValue'].includes(String(value.property)))
                .map(value => value.property === 'targetValue' ? { ...value, writeable: false } : value),
        };
        await helper.createNode(100, node);
        assert.strictEqual(adapter.objects['nodeID_100.Binary_Switch.currentValue_1'].common.role, 'switch');
        assert.strictEqual(adapter.objects['nodeID_100.Binary_Switch.targetValue_1'].common.write, false);
        assert.ok(!adapter.objects.nodeID_100.native.typeDetector.includes('socket'));

        const current = adapter.objects['nodeID_100.Binary_Switch.currentValue_1'];
        current.native.valueId = undefined;
        current.common.write = true;
        await helper.createNode(100, node);
        assert.strictEqual(current.common.role, 'switch');
        assert.ok(!adapter.objects.nodeID_100.native.typeDetector.includes('socket'));
        assert.strictEqual(adapter.objects.nodeID_100.native.typeDetectorStatus, 'stale');
    });

    it('does not rewrite unchanged device detection metadata', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        const node = { name: 'Switch', values: [switchValue(1)] };

        await helper.createNode(5, node);
        adapter.writes.length = 0;
        await helper.createNode(5, node);

        assert.ok(!adapter.writes.some((entry) => entry.id === 'nodeID_005'));
    });

    it('does not classify shutter controls as sockets', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        const shutterControl = {
            commandClass: 38,
            commandClassName: 'Multilevel Switch',
            endpoint: 0,
            property: 'Open',
            propertyName: 'Open',
            type: 'boolean',
            readable: false,
            writeable: true,
            value: false,
        };

        await helper.createNode(5, {
            name: 'Shutter',
            deviceClass: { generic: 17, specific: 6 },
            values: [switchValue(0), shutterControl],
        });

        assert.ok(!adapter.objects.nodeID_005.native.typeDetector.includes('socket'));
        assert.deepStrictEqual(adapter.objects.nodeID_005.native.commandClasses.map((entry) => entry.id), [37, 38]);
    });

    it('classifies a motor-control switch as blind and preserves shutter metadata', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};

        await helper.createNode(5, {
            name: 'Shutter',
            deviceClass: { generic: 17, specific: 6 },
            values: [
                {
                    commandClass: 38,
                    commandClassName: 'Multilevel Switch',
                    endpoint: 0,
                    property: 'currentValue',
                    propertyName: 'currentValue',
                    type: 'number',
                    readable: true,
                    writeable: false,
                    min: 0,
                    max: 99,
                    value: 50,
                },
                {
                    commandClass: 38,
                    commandClassName: 'Multilevel Switch',
                    endpoint: 0,
                    property: 'targetValue',
                    propertyName: 'targetValue',
                    type: 'number',
                    readable: true,
                    writeable: true,
                    min: 0,
                    max: 99,
                    value: 50,
                },
            ],
        });

        const native = adapter.objects.nodeID_005.native;
        assert.ok(native.typeDetector.includes('blind'));
        assert.ok(!native.typeDetector.includes('socket'));
    });

    it('does not assign a stop role to restorePrevious or alter an existing role', async () => {
        const adapter = createAdapter();
        const warnings = [];
        adapter.log.warn = message => warnings.push(message);
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        const value = {
            commandClass: 38, commandClassName: 'Multilevel Switch', endpoint: 0,
            property: 'restorePrevious', propertyName: 'restorePrevious',
            type: 'boolean', readable: false, writeable: true, value: false,
        };
        const node = { name: 'Shutter', deviceClass: { generic: 17, specific: 6 }, values: [value] };
        const path = 'nodeID_005.Multilevel_Switch.restorePrevious';

        await helper.createNode(5, node);
        assert.notStrictEqual(adapter.objects[path].common.role, 'button.stop.blind');
        adapter.objects[path].common.role = 'button.stop.blind';
        await helper.createNode(5, node);
        assert.strictEqual(adapter.objects[path].common.role, 'button.stop.blind');
        assert.ok(warnings.some(message => message.includes('restorePrevious is not a stop command')));
    });

    it('detects a write-only blind target', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        await helper.createNode(5, {
            name: 'Blind',
            deviceClass: { generic: 17, specific: 6 },
            values: [{
                commandClass: 38, commandClassName: 'Multilevel Switch', endpoint: 0,
                property: 'targetValue', propertyName: 'targetValue',
                type: 'number', readable: false, writeable: true, value: 30,
            }],
        });
        assert.ok(adapter.objects.nodeID_005.native.typeDetector.includes('blind'));
    });

    it('keeps independent binary switches on another endpoint', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        await helper.createNode(5, {
            name: 'Multilevel device',
            deviceClass: { generic: 17, specific: 6 },
            values: [{
                commandClass: 38, commandClassName: 'Multilevel Switch', endpoint: 0,
                property: 'targetValue', propertyName: 'targetValue',
                type: 'number', readable: true, writeable: true, value: 30,
            }, switchValue(2)],
        });
        const endpoints = adapter.objects.nodeID_005.native.typeDetectorEndpoints;
        assert.ok(endpoints.find(entry => entry.endpoint === 0)?.types.includes('blind'));
        assert.ok(endpoints.find(entry => entry.endpoint === 2)?.types.includes('socket'));
    });

    it('uses the endpoint device class instead of the root class for multilevel controls', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        const target = endpoint => ({
            commandClass: 38, commandClassName: 'Multilevel Switch', endpoint,
            property: 'targetValue', propertyName: 'targetValue',
            type: 'number', readable: true, writeable: true, value: 30,
        });
        await helper.createNode(5, {
            name: 'Mixed device',
            deviceClass: { generic: 17, specific: 6 },
            endpoints: [
                { index: 1, deviceClass: { generic: 17, specific: 6 } },
                { index: 2, deviceClass: { generic: 17, specific: 1 } },
            ],
            values: [target(1), target(2)],
        });
        const endpoints = adapter.objects.nodeID_005.native.typeDetectorEndpoints;
        assert.ok(endpoints.find(entry => entry.endpoint === 1)?.types.includes('blind'));
        assert.ok(endpoints.find(entry => entry.endpoint === 2)?.types.includes('dimmer'));
    });

    it('does not match a keyed value to an unkeyed state during refresh', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        const unkeyed = switchValue(0);
        await helper.createNode(5, { name: 'Switch', values: [unkeyed] });
        await helper.refreshTypeDetection('nodeID_005', {
            name: 'Switch',
            values: [{ ...unkeyed, propertyKey: 1 }],
        });
        assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetector, []);
        assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'stale');
    });

    it('labels object read failures and detection failures separately', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        await helper.createNode(5, { name: 'Switch', values: [switchValue(0)] });
        const previous = structuredClone(adapter.objects.nodeID_005.native.typeDetector);
        const getObject = adapter.getObjectAsync;
        adapter.getObjectAsync = async id => {
            if (id === 'nodeID_005') {
                throw new Error('device read failed');
            }
            return getObject(id);
        };
        await assert.rejects(() => helper.refreshTypeDetection('nodeID_005', {
            name: 'Switch', values: [switchValue(0)],
        }), /device read failed/);
        assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'read-error');
        adapter.getObjectAsync = getObject;

        const { ChannelDetector } = require('@iobroker/type-detector');
        const detect = ChannelDetector.prototype.detect;
        try {
            ChannelDetector.prototype.detect = () => { throw new Error('detection failed'); };
            await assert.rejects(() => helper.refreshTypeDetection('nodeID_005', {
                name: 'Switch', values: [switchValue(0)],
            }), /detection failed/);
        } finally {
            ChannelDetector.prototype.detect = detect;
        }
        assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'error');
        assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetector, previous);
    });

    it('recognizes independent switches from the multi-endpoint node fixture', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        const node = structuredClone(require('../jsons/node_100.json'));
        node.values = node.values.filter((value) => [37, 50].includes(value.commandClass));

        await helper.createNode(100, node);

        const endpoints = adapter.objects.nodeID_100.native.typeDetectorEndpoints;
        assert.ok(endpoints.find((entry) => entry.endpoint === 1)?.types.includes('socket'));
        assert.ok(endpoints.find((entry) => entry.endpoint === 2)?.types.includes('socket'));
    });

    describe('type detection through main.js events', () => {
        const mainPath = require.resolve('../../main');
        const corePath = require.resolve('@iobroker/adapter-core');
        let savedCore;
        let savedMain;
        /** @type {any} */
        let adapter;

        function createMainAdapter() {
            savedCore = require.cache[corePath];
            savedMain = require.cache[mainPath];
            class FakeAdapter {
                constructor() {
                    Object.assign(this, createAdapter());
                    this.config = { connectionType: 'ws' };
                }
                on() {}
                async getStateAsync() { return null; }
            }
            // @ts-expect-error Only fields used by require are needed by this test stub.
            require.cache[corePath] = { id: corePath, filename: corePath, loaded: true, exports: { Adapter: FakeAdapter } };
            delete require.cache[mainPath];
            adapter = require('../../main')({});
            adapter.helper = new Helper(adapter);
            adapter.statesController = {
                async deleteState(id) { delete adapter.objects[id]; },
            };
            return adapter;
        }

        async function sendEvent(event, args) {
            await adapter.messageParse(JSON.stringify({ type: 'event', event: { event, nodeId: 5, args } }));
        }

        async function flushDetection() {
            await new Promise(resolve => setTimeout(resolve, 320));
            await adapter.messageParseMutex;
        }

        afterEach(() => {
            for (const timer of Object.values(adapter?.typeDetectionTimers ?? {})) {
                clearTimeout(timer);
            }
            if (savedCore) {
                require.cache[corePath] = savedCore;
            } else {
                delete require.cache[corePath];
            }
            if (savedMain) {
                require.cache[mainPath] = savedMain;
            } else {
                delete require.cache[mainPath];
            }
            adapter = null;
        });

        it('creates and detects an added value, then removes only that endpoint', async () => {
            createMainAdapter();
            const node = { name: 'Switch', values: [switchValue(1)] };
            await adapter.helper.createNode(5, node);
            adapter.nodeCache.nodeID_005 = { nodeData: node };
            const added = { ...switchValue(2), newValue: false };
            await sendEvent('value added', added);
            await flushDetection();

            const path = 'nodeID_005.Binary_Switch.targetValue_2';
            assert.deepStrictEqual(adapter.objects[path].native.valueId,
                { commandClass: 37, endpoint: 2, property: 'targetValue' });
            assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetectorEndpoints, [
                { endpoint: 1, types: ['socket'] }, { endpoint: 2, types: ['socket'] },
            ]);
            await sendEvent('value removed', added);
            await flushDetection();
            assert.strictEqual(adapter.objects[path], undefined);
            assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetectorEndpoints, [
                { endpoint: 1, types: ['socket'] },
            ]);
            await sendEvent('value added', added);
            await flushDetection();
            assert.ok(adapter.objects[path]);
            assert.ok(adapter.objects.nodeID_005.native.typeDetectorEndpoints
                .find(entry => entry.endpoint === 2)?.types.includes('socket'));
        });

        it('marks incomplete additions stale and applies later metadata without changing the role', async () => {
            createMainAdapter();
            const node = { name: 'Switch', values: [] };
            await adapter.helper.createNode(5, node);
            adapter.nodeCache.nodeID_005 = { nodeData: node };
            const added = {
                commandClass: 37, commandClassName: 'Binary Switch', endpoint: 1,
                property: 'targetValue', propertyName: 'targetValue', newValue: false,
            };
            await sendEvent('value added', added);
            await flushDetection();
            const state = adapter.objects['nodeID_005.Binary_Switch.targetValue_1'];
            const role = state.common.role;
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'stale');

            await sendEvent('metadata updated', {
                ...added, metadata: { type: 'boolean', readable: false, writeable: true },
            });
            await flushDetection();
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'ok');
            assert.ok(adapter.objects.nodeID_005.native.typeDetector.includes('socket'));
            assert.strictEqual(adapter.objects['nodeID_005.Binary_Switch.targetValue_1'].common.role, role);
            assert.strictEqual(adapter.objects['nodeID_005.Binary_Switch.targetValue_1'].common.read, false);
        });

        it('completes fixture metadata and refuses writes after permission becomes read-only', async () => {
            createMainAdapter();
            const fixture = shutterFixture();
            const target = fixture.values.find(value => value.commandClass === 38 && value.property === 'targetValue');
            assert.ok(target);
            const node = { ...fixture, values: [] };
            await adapter.helper.createNode(5, node);
            adapter.nodeCache.nodeID_005 = { nodeData: node };
            const added = {
                commandClass: target.commandClass, commandClassName: target.commandClassName,
                endpoint: target.endpoint, property: target.property, propertyName: target.propertyName,
                newValue: target.value,
            };
            await sendEvent('value added', added);
            await flushDetection();
            const path = 'nodeID_005.Multilevel_Switch.targetValue';
            const role = adapter.objects[path].common.role;
            assert.strictEqual(adapter.objects[path].common.write, false);
            assert.ok(!adapter.subscriptions.includes(path));

            const states = structuredClone(require('../jsons/node_100.json').values[0].states);
            await sendEvent('metadata updated', [added, {
                type: target.type, readable: target.readable, writeable: target.writeable,
                min: target.min, max: target.max, label: target.label, unit: '%', states,
            }]);
            await flushDetection();
            const state = adapter.objects[path];
            assert.strictEqual(state.common.role, role);
            assert.strictEqual(state.common.type, target.type);
            assert.strictEqual(state.common.read, target.readable);
            assert.strictEqual(state.common.write, true);
            assert.strictEqual(state.common.min, target.min);
            assert.strictEqual(state.common.max, target.max);
            assert.strictEqual(state.common.def, target.min);
            assert.strictEqual(state.common.unit, '%');
            assert.strictEqual(state.common.desc, target.label);
            assert.deepStrictEqual(state.common.states, states);
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'ok');
            assert.ok(adapter.subscriptions.includes(path));

            const sent = [];
            adapter.allNodesCreated = true;
            adapter.websocketController = { send: message => sent.push(message) };
            const getObject = adapter.getObjectAsync;
            adapter.getObjectAsync = id => getObject(id.replace(/^zwavews\.0\./, ''));
            adapter.getStateAsync = async id => ({ val: id === 'info.sendMessageAllowed' });
            adapter.setStateChanged = () => {};
            await adapter.onStateChange(`zwavews.0.${path}`, { val: 50, ack: false });
            assert.ok(sent[0]);
            assert.strictEqual(JSON.parse(sent[0]).command, 'node.set_value');
            sent.length = 0;
            await sendEvent('metadata updated', { ...added, writeable: false });
            await adapter.onStateChange(`zwavews.0.${path}`, { val: 50, ack: false });
            assert.deepStrictEqual(sent, []);
            await flushDetection();
            assert.strictEqual(adapter.objects[path].common.write, false);
            assert.strictEqual(adapter.objects[path].common.role, role);
            assert.ok(!adapter.objects.nodeID_005.native.typeDetector.includes('blind'));
            await adapter.onStateChange(`zwavews.0.${path}`, { val: 50, ack: false });
            assert.deepStrictEqual(sent, []);
            await adapter.onStateChange('zwavews.0.nodeID_005.reInterview', { val: true, ack: false });
            assert.ok(sent[0]);
            assert.strictEqual(JSON.parse(sent[0]).command, 'node.refresh_info');
            sent.length = 0;
            const open = fixture.values.find(value => value.commandClass === 38 && value.property === 'Open');
            assert.ok(open);
            await sendEvent('value added', { ...open, newValue: false });
            await flushDetection();
            await sendEvent('metadata updated', { ...open, writeable: false });
            await adapter.onStateChange('zwavews.0.nodeID_005.Multilevel_Switch.Open', { val: true, ack: false });
            assert.deepStrictEqual(sent, []);
        });

        it('keeps edited fixture bounds when completing delayed metadata', async () => {
            createMainAdapter();
            const fixture = shutterFixture();
            const target = fixture.values.find(value => value.commandClass === 38 && value.property === 'targetValue');
            assert.ok(target);
            const node = { ...fixture, values: [] };
            await adapter.helper.createNode(5, node);
            adapter.nodeCache.nodeID_005 = { nodeData: node };
            const added = {
                commandClass: target.commandClass, commandClassName: target.commandClassName,
                endpoint: target.endpoint, property: target.property, propertyName: target.propertyName,
                newValue: target.value,
            };
            await sendEvent('value added', added);
            await flushDetection();
            const path = 'nodeID_005.Multilevel_Switch.targetValue';
            adapter.objects[path].common.min = 25;
            const role = adapter.objects[path].common.role;
            await sendEvent('metadata updated', {
                ...added, metadata: { type: target.type, readable: target.readable,
                    writeable: target.writeable, min: target.min, max: target.max },
            });
            await flushDetection();
            assert.strictEqual(adapter.objects[path].common.min, 25);
            assert.strictEqual(adapter.objects[path].common.role, role);
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'stale');
        });

        it('marks a conflicting fixture type update stale without changing the state', async () => {
            createMainAdapter();
            const fixture = shutterFixture();
            const target = fixture.values.find(value => value.commandClass === 38 && value.property === 'targetValue');
            assert.ok(target);
            const node = { ...fixture, values: [target] };
            await adapter.helper.createNode(5, node);
            adapter.nodeCache.nodeID_005 = { nodeData: node };
            const path = 'nodeID_005.Multilevel_Switch.targetValue';
            const role = adapter.objects[path].common.role;
            await sendEvent('metadata updated', {
                commandClass: target.commandClass, endpoint: target.endpoint,
                property: target.property, type: 'boolean',
            });
            await flushDetection();
            assert.strictEqual(adapter.objects[path].common.type, 'number');
            assert.strictEqual(adapter.objects[path].common.role, role);
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'stale');
        });

        it('merges top-level, nested and separate fixture metadata with newest fields taking precedence', async () => {
            createMainAdapter();
            const fixture = shutterFixture();
            const sensor = fixture.values.find(value => value.commandClass === 49 && value.property === 'Air temperature');
            assert.ok(sensor);
            sensor.metadata = { type: sensor.type, readable: sensor.readable, writeable: sensor.writeable, unit: sensor.unit };
            const node = { ...fixture, values: [sensor] };
            await adapter.helper.createNode(5, node);
            adapter.nodeCache.nodeID_005 = { nodeData: node };
            const identity = {
                commandClass: sensor.commandClass, endpoint: sensor.endpoint, property: sensor.property,
            };
            await sendEvent('metadata updated', { ...identity, unit: 'F' });
            await flushDetection();
            assert.strictEqual(node.values[0].metadata?.unit, 'F');
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'stale');
            await sendEvent('metadata updated', { ...identity, metadata: { unit: 'K' } });
            await flushDetection();
            assert.strictEqual(node.values[0].metadata?.unit, 'K');
            await sendEvent('metadata updated', { ...identity, min: 5 });
            await flushDetection();
            assert.strictEqual(node.values[0].metadata?.min, 5);
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'stale');
            await sendEvent('metadata updated', [identity, { metadata: { unit: 'R' } }]);
            await flushDetection();
            assert.strictEqual(node.values[0].metadata?.unit, 'R');
            await sendEvent('metadata updated', [identity, { unit: 'C', min: -20, max: 100 }]);
            await flushDetection();
            assert.strictEqual(node.values[0].metadata?.unit, 'C');
            assert.strictEqual(node.values[0].metadata?.min, -20);
            assert.strictEqual(node.values[0].metadata?.max, 100);
            assert.strictEqual(node.values[0].metadata?.commandClass, undefined);
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'stale');
        });

        it('keeps user-edited roles and marks conflicting metadata stale', async () => {
            createMainAdapter();
            const node = { name: 'Switch', values: [switchValue(1)] };
            await adapter.helper.createNode(5, node);
            adapter.nodeCache.nodeID_005 = { nodeData: node };
            const path = 'nodeID_005.Binary_Switch.targetValue_1';
            adapter.objects[path].common.role = 'switch.custom';
            await sendEvent('metadata updated', {
                ...switchValue(1), metadata: { type: 'boolean', readable: false, writeable: true },
            });
            await flushDetection();
            assert.strictEqual(adapter.objects[path].common.role, 'switch.custom');
            assert.strictEqual(adapter.objects[path].common.read, true);
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'stale');
        });

        it('completes an added state when full ready information arrives', async () => {
            createMainAdapter();
            const node = { name: 'Switch', values: [] };
            await adapter.helper.createNode(5, node);
            adapter.nodeCache.nodeID_005 = { nodeData: node };
            const added = {
                commandClass: 37, commandClassName: 'Binary Switch', endpoint: 1,
                property: 'targetValue', propertyName: 'targetValue', newValue: false,
            };
            await sendEvent('value added', added);
            await flushDetection();
            const path = 'nodeID_005.Binary_Switch.targetValue_1';
            const role = adapter.objects[path].common.role;
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'stale');

            const ready = {
                name: 'Switch',
                values: [{ ...added, type: 'boolean', readable: false, writeable: true, value: false }],
            };
            await adapter.messageParse(JSON.stringify({
                type: 'event', event: { event: 'ready', nodeId: 5, nodeState: ready },
            }));
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'ok');
            assert.ok(adapter.objects.nodeID_005.native.typeDetector.includes('socket'));
            assert.strictEqual(adapter.objects[path].common.role, role);
            assert.strictEqual(adapter.objects[path].common.read, false);
        });

        it('removes only the value with the matching property key', async () => {
            createMainAdapter();
            const meter = key => ({
                commandClass: 50, commandClassName: 'Meter', endpoint: 0,
                property: 'value', propertyName: 'value', propertyKey: key,
                propertyKeyName: `Electric_kWh_${key}`,
                type: 'number', readable: true, writeable: false, unit: 'kWh', value: key,
            });
            const node = { name: 'Meter', values: [meter(1), meter(2)] };
            await adapter.helper.createNode(5, node);
            adapter.nodeCache.nodeID_005 = { nodeData: node };
            await sendEvent('value removed', [{ id: 5 }, meter(1)]);
            await flushDetection();
            assert.deepStrictEqual(node.values.map(value => value.propertyKey), [2]);
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'ok');
        });

        it('does not delete an ambiguous value mapping', async () => {
            createMainAdapter();
            const node = { name: 'Switch', values: [switchValue(1)] };
            await adapter.helper.createNode(5, node);
            adapter.nodeCache.nodeID_005 = { nodeData: node };
            const path = 'nodeID_005.Binary_Switch.targetValue_1';
            const duplicate = 'nodeID_005.Binary_Switch.duplicate_1';
            adapter.objects[duplicate] = structuredClone(adapter.objects[path]);
            await sendEvent('value removed', [{ id: 5 }, switchValue(1)]);
            await flushDetection();
            assert.ok(adapter.objects[path]);
            assert.ok(adapter.objects[duplicate]);
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'stale');
        });

        it('marks an unidentifiable metadata event stale instead of claiming success', async () => {
            createMainAdapter();
            const node = { name: 'Switch', values: [switchValue(1)] };
            await adapter.helper.createNode(5, node);
            adapter.nodeCache.nodeID_005 = { nodeData: node };
            await sendEvent('metadata updated', { type: 'boolean', readable: false });
            await flushDetection();
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'stale');
        });

        it('marks value creation failures as errors without replacing earlier results', async () => {
            createMainAdapter();
            const node = { name: 'Switch', values: [switchValue(1)] };
            await adapter.helper.createNode(5, node);
            adapter.nodeCache.nodeID_005 = { nodeData: node };
            const previous = structuredClone(adapter.objects.nodeID_005.native.typeDetector);
            const errors = [];
            adapter.log.error = message => errors.push(String(message));
            adapter.helper.createDetectionValue = async () => { throw new Error('creation failed'); };

            await sendEvent('value added', { ...switchValue(2), newValue: false });
            assert.strictEqual(adapter.objects.nodeID_005.native.typeDetectorStatus, 'error');
            assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetector, previous);
            assert.ok(errors.some(message => message.includes('creation failed')));
        });

        it('serializes a slow detection refresh with subsequent value events', async () => {
            createMainAdapter();
            const node = { name: 'Switch', values: [switchValue(1)] };
            await adapter.helper.createNode(5, node);
            adapter.nodeCache.nodeID_005 = { nodeData: node };
            const refresh = adapter.helper.refreshTypeDetection.bind(adapter.helper);
            let release = () => {};
            let started = () => {};
            /** @type {Promise<void>} */
            const startedRefresh = new Promise(resolve => { started = resolve; });
            /** @type {Promise<void>} */
            const gate = new Promise(resolve => { release = resolve; });
            let first = true;
            adapter.helper.refreshTypeDetection = async (...args) => {
                if (first) {
                    first = false;
                    started();
                    await gate;
                }
                return refresh(...args);
            };
            const added = { ...switchValue(2), newValue: false };
            await sendEvent('value added', added);
            await startedRefresh;
            const removal = sendEvent('value removed', [{ id: 5 }, added]);
            release();
            await removal;
            await flushDetection();
            assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetectorEndpoints, [
                { endpoint: 1, types: ['socket'] },
            ]);
        });
    });

    it('derives battery, sensor and meter roles from centralized value metadata', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};

        const values = [
            {
                commandClass: 128,
                commandClassName: 'Battery',
                endpoint: 0,
                property: 'level',
                propertyName: 'level',
                metadata: { type: 'number', readable: true, writeable: false, unit: '%' },
                value: 75,
            },
            {
                commandClass: 49,
                commandClassName: 'Multilevel Sensor',
                endpoint: 0,
                property: 'Humidity',
                propertyName: 'Humidity',
                metadata: { type: 'number', readable: true, writeable: false, unit: '%' },
                value: 55,
            },
            {
                commandClass: 50,
                commandClassName: 'Meter',
                endpoint: 0,
                property: 'value',
                propertyName: 'value',
                propertyKey: 65536,
                propertyKeyName: 'Electric_kWh_Consumed',
                metadata: { type: 'number', readable: true, writeable: false, unit: 'kWh' },
                value: 12.5,
            },
        ];

        await helper.createNode(5, { name: 'Sensors', values });

        const roles = Object.values(adapter.objects)
            .filter(object => object.type === 'state')
            .map(object => object.common.role);
        assert.ok(roles.includes('value.battery'));
        assert.ok(roles.includes('value.humidity'));
        assert.ok(roles.includes('value.energy.consumed'));
    });

    it('classifies dimmer controls from a multilevel light device', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};

        await helper.createNode(5, {
            name: 'Dimmer',
            deviceClass: { generic: 17, specific: 1 },
            values: [
                {
                    commandClass: 38,
                    commandClassName: 'Multilevel Switch',
                    endpoint: 1,
                    property: 'currentValue',
                    propertyName: 'currentValue',
                    type: 'number',
                    readable: true,
                    writeable: false,
                    min: 0,
                    max: 99,
                    value: 40,
                },
                {
                    commandClass: 38,
                    commandClassName: 'Multilevel Switch',
                    endpoint: 1,
                    property: 'targetValue',
                    propertyName: 'targetValue',
                    type: 'number',
                    readable: true,
                    writeable: true,
                    min: 0,
                    max: 99,
                    value: 40,
                },
            ],
        });

        assert.ok(adapter.objects.nodeID_005.native.typeDetector.includes('dimmer'));
        assert.ok(!adapter.objects.nodeID_005.native.typeDetector.includes('socket'));
    });

    it('does not overwrite a pinned or explicitly marked user role', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};
        const path = 'nodeID_005.Multilevel_Sensor.Air_temperature_1';
        adapter.objects[path] = {
            type: 'state',
            common: { name: 'temperature', role: 'state', type: 'number', read: true, write: false },
            native: {
                valueId: { commandClass: 49, endpoint: 1, property: 'Air temperature' },
                typeDetectorRolePinned: true,
            },
        };
        adapter.objects.nodeID_005 = {
            type: 'device',
            common: { name: 'Sensor' },
            native: {},
        };

        await helper.createNode(5, {
            name: 'Sensor',
            values: [{
                commandClass: 49,
                commandClassName: 'Multilevel Sensor',
                endpoint: 1,
                property: 'Air temperature',
                propertyName: 'Air temperature',
                metadata: { type: 'number', readable: true, writeable: false, unit: '°C' },
                value: 21,
            }],
        });

        assert.strictEqual(adapter.objects[path].common.role, 'state');
    });

    it('excludes unreadable and write-only states from detection', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};

        await helper.createNode(5, {
            name: 'Sensor',
            values: [{
                commandClass: 49,
                commandClassName: 'Multilevel Sensor',
                endpoint: 1,
                property: 'Air temperature',
                propertyName: 'Air temperature',
                metadata: { type: 'number', readable: false, writeable: true, unit: '°C' },
                value: 21,
            }],
        });

        assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetectorEndpoints, []);
        assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetector, []);
    });

    it('handles add and remove refreshes in the detector value list', async () => {
        const adapter = createAdapter();
        const helper = new Helper(adapter);
        helper.parse = async () => {};

        await helper.createNode(5, { name: 'Node', values: [switchValue(1)] });
        await helper.createNode(5, { name: 'Node', values: [switchValue(1), switchValue(2)] });
        assert.ok(adapter.objects.nodeID_005.native.typeDetectorEndpoints
            .find(entry => entry.endpoint === 2)?.types.includes('socket'));

        await helper.refreshTypeDetection('nodeID_005', {
            name: 'Node',
            values: [switchValue(2)],
        });
        assert.deepStrictEqual(adapter.objects.nodeID_005.native.typeDetectorEndpoints, [
            { endpoint: 2, types: ['socket'] },
        ]);
    });
});
