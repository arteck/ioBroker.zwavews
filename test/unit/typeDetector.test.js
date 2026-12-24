'use strict';

const assert = require('assert');
const { describe, it } = require('mocha');
const { Helper } = require('../../lib/helper');

function createAdapter() {
    const objects = {};
    const writes = [];
    return {
        namespace: 'zwavews.0',
        name: 'zwavews',
        instance: 0,
        objects,
        writes,
        log: {
            info() {},
            warn() {},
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
        subscribeStates() {},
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

    it('updates old generic sensor roles while preserving custom roles', async () => {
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

        assert.strictEqual(adapter.objects[genericPath].common.role, 'value.temperature');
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
