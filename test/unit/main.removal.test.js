'use strict';

/**
 * Verlassen des Z-Wave-Netzes, mit dem echten main.js und dem echten Helper.
 * Ersetzt wird nur @iobroker/adapter-core (FakeAdapter mit Objekten und States im Speicher).
 */

const assert = require('assert');
const { describe, it, afterEach } = require('mocha');
const path = require('path');

const corePath = require.resolve('@iobroker/adapter-core');
const mainPath = path.join(__dirname, '../../main.js');

class FakeAdapter {
    constructor() {
        this.config = { connectionType: 'ws', wsServerIP: '', newTypeEvent: true, useEventInDesc: false };
        this.namespace = 'zwavews.0';
        this.name = 'zwavews';
        this.instance = 0;
        /** @type {Record<string, string[]>} */
        this.logs = { info: [], warn: [], error: [], debug: [] };
        /** @type {any} */
        this.log = {};
        for (const level of Object.keys(this.logs)) {
            this.log[level] = (/** @type {any} */ m) => this.logs[level].push(String(m));
        }
        /** @type {Record<string, any>} */
        this.objects = {};
        /** @type {Record<string, {val: any, ack: boolean}>} */
        this.states = { 'info.sendMessageAllowed': { val: true, ack: true } };
        /** @type {any[]} */
        this.answers = [];
    }
    on() {}
    subscribeStates() {}
    async getStatesAsync() {
        return {};
    }
    /** @param {string} id State-ID */
    async getStateAsync(id) {
        return this.states[id] || null;
    }
    /**
     * @param {string} id   State-ID
     * @param {any}    val  Wert
     * @param {boolean} ack Bestätigt
     */
    async setStateAsync(id, val, ack) {
        this.states[id] = { val, ack };
    }
    /**
     * @param {string} id   State-ID
     * @param {any}    val  Wert
     * @param {boolean} ack Bestätigt
     */
    async setStateChangedAsync(id, val, ack) {
        this.states[id] = { val, ack };
    }
    /**
     * @param {string} id   State-ID
     * @param {any}    val  Wert
     * @param {boolean} ack Bestätigt
     */
    setStateChanged(id, val, ack) {
        return this.setStateChangedAsync(id, val, ack);
    }
    /** @param {string} id Objekt-ID */
    async getObjectAsync(id) {
        return this.objects[id] ? structuredClone(this.objects[id]) : null;
    }
    /**
     * @param {string} id  Objekt-ID
     * @param {any}    obj Objekt
     */
    async setObjectAsync(id, obj) {
        this.objects[id] = obj;
    }
    /**
     * @param {string} id  Objekt-ID
     * @param {any}    obj Objekt
     */
    async setObjectNotExistsAsync(id, obj) {
        this.objects[id] = this.objects[id] || obj;
    }
    /**
     * @param {string} id  Objekt-ID
     * @param {any}    obj Objekt
     */
    async extendObjectAsync(id, obj) {
        const old = this.objects[id] || {};
        this.objects[id] = {
            ...old,
            ...obj,
            common: { ...old.common, ...obj.common },
            native: { ...old.native, ...obj.native },
        };
    }
    /** @param {string} pattern Vollständige Objekt-ID mit * am Ende; liefert nur States */
    async getForeignObjectsAsync(pattern) {
        const prefix = pattern.slice(0, -1);
        return Object.fromEntries(
            Object.entries(this.objects)
                .map(([id, obj]) => [`${this.namespace}.${id}`, obj])
                .filter(([id, obj]) => id.startsWith(prefix) && obj.type === 'state')
                .map(([id, obj]) => [id, structuredClone(obj)]),
        );
    }
    /**
     * @param {string} id         Objekt-ID
     * @param {{recursive?: boolean}} [options] recursive: auch alles darunter
     */
    async delObjectAsync(id, options = {}) {
        for (const store of [this.objects, this.states]) {
            for (const key of Object.keys(store)) {
                if (key === id || (options.recursive && key.startsWith(`${id}.`))) {
                    delete store[key];
                }
            }
        }
    }
    /**
     * @param {string} to       Empfänger
     * @param {string} command  Befehl
     * @param {any}    message  Antwort
     * @param {any}    callback Rückruf des Absenders
     */
    sendTo(to, command, message, callback) {
        this.answers.push({ to, command, message, callback });
    }
}

class FakeWs {
    constructor() {
        this.open = true;
        /** @type {any[]} */
        this.sent = [];
    }
    isConnected() {
        return this.open;
    }
    /** @param {string} message Die JSON-Nachricht */
    send(message) {
        this.sent.push(JSON.parse(message));
    }
    allTimerClear() {}
    closeConnection() {
        this.open = false;
    }
}

/** @type {any} */
let current = null;
const savedCore = require.cache[corePath];

/** @param {number} nodeId Knotennummer */
function nodeState(nodeId) {
    return { nodeId, ready: true, status: 4, name: `Lamp ${nodeId}`, values: [] };
}

/**
 * Adapter aus main.js, verbunden: Startzustand mit dem Controller (Knoten 1) und den Knoten 7 und 13.
 *
 * @returns {Promise<{adapter: any, ws: FakeWs}>} Adapter und Fake-WebsocketController
 */
async function connectedAdapter() {
    // @ts-expect-error: nur die von require genutzten Felder
    require.cache[corePath] = { id: corePath, filename: corePath, loaded: true, exports: { Adapter: FakeAdapter } };
    delete require.cache[mainPath];
    const adapter = require(mainPath)({});
    current = adapter;
    await adapter.onReady();
    const ws = new FakeWs();
    adapter.websocketController = ws;
    await startState(adapter);
    return { adapter, ws };
}

/**
 * @param {any}      adapter          Der Adapter
 * @param {number}   [inclusionState] Zustand des Controllers
 * @param {number[]} [nodes]          Knotennummern
 */
async function startState(adapter, inclusionState = 0, nodes = [1, 7, 13]) {
    adapter.allNodesCreated = false;
    const state = { controller: { inclusionState, ownNodeId: 1 }, nodes: nodes.map(nodeState) };
    await adapter.messageParse(JSON.stringify({ type: 'result', success: true, result: { state } }));
}

/**
 * @param {any}    adapter Der Adapter
 * @param {object} event   Das Event
 */
function sendEvent(adapter, event) {
    return adapter.messageParse(JSON.stringify({ type: 'event', event: { source: 'controller', ...event } }));
}

/** Nach jedem Test: Timer anhalten und das echte @iobroker/adapter-core zurücksetzen. */
function cleanUp() {
    if (current) {
        current.inclusionController.allTimerClear();
        current.removalController.allTimerClear();
    }
    current = null;
    delete require.cache[mainPath];
    if (savedCore) {
        require.cache[corePath] = savedCore;
    } else {
        delete require.cache[corePath];
    }
}

describe('main.js "node removed"', () => {
    afterEach(cleanUp);

    it('marks the node of a real event (node and reason, no nodeId) as deleted, dead and not ready', async () => {
        const { adapter } = await connectedAdapter();
        assert.strictEqual(adapter.objects.nodeID_007.common.name, 'Lamp 7');
        await sendEvent(adapter, { event: 'node removed', node: nodeState(7), reason: 0 });
        assert.strictEqual(adapter.objects.nodeID_007.common.name, 'Node is Deleted');
        assert.strictEqual(adapter.states['nodeID_007.status'].val, 'dead');
        assert.strictEqual(adapter.states['nodeID_007.ready'].val, false);
        assert.strictEqual(adapter.objects.nodeID_013.common.name, 'Lamp 13', 'other nodes stay as they are');
        assert.strictEqual(adapter.states['nodeID_013.ready'].val, true);
        assert.deepStrictEqual(adapter.logs.error, ['Delete nodeID_007']);
    });

    it('uses the description instead of the name with useEventInDesc', async () => {
        const { adapter } = await connectedAdapter();
        adapter.config.useEventInDesc = true;
        await sendEvent(adapter, { event: 'node removed', node: nodeState(7), reason: 0 });
        assert.strictEqual(adapter.objects.nodeID_007.common.name, 'Lamp 7');
        assert.strictEqual(adapter.objects.nodeID_007.common.desc, 'Node is Deleted');
    });

    it('does not mark a replaced node, and creates nothing for a node without objects', async () => {
        const { adapter } = await connectedAdapter();
        await sendEvent(adapter, { event: 'node removed', node: nodeState(7), reason: 3 });
        await sendEvent(adapter, { event: 'node removed', node: nodeState(7), reason: 4 });
        assert.strictEqual(adapter.objects.nodeID_007.common.name, 'Lamp 7');
        const before = Object.keys({ ...adapter.objects, ...adapter.states }).sort();
        await sendEvent(adapter, { event: 'node removed', node: nodeState(99), reason: 0 });
        assert.deepStrictEqual(Object.keys({ ...adapter.objects, ...adapter.states }).sort(), before);
        assert.deepStrictEqual(adapter.logs.error, []);
    });
});

/**
 * Befehl per sendTo, wie ihn js-controller an den Adapter gibt.
 *
 * @param {any}    adapter   Der Adapter
 * @param {string} command   startRemoval oder stopRemoval
 * @param {any}    [message] Der Inhalt
 * @returns {Promise<void>}
 */
function sendCommand(adapter, command, message = {}) {
    return adapter.onMessage({ command, message, from: 'system.adapter.test.0', callback: { id: 5 } });
}

/**
 * @param {any}    adapter Der Adapter
 * @param {FakeWs} ws      Fake-WebsocketController
 * @param {object} fields  Felder des Ergebnisses zum letzten gesendeten Befehl
 */
function sendResult(adapter, ws, fields) {
    const { messageId } = ws.sent[ws.sent.length - 1];
    return adapter.messageParse(JSON.stringify({ type: 'result', messageId, ...fields }));
}

/**
 * @param {any}    adapter Der Adapter
 * @param {number} state   InclusionState
 */
function zwave(adapter, state) {
    return sendEvent(adapter, { event: 'inclusion state changed', state });
}

const removalState = (/** @type {any} */ adapter) => JSON.parse(adapter.states['info.removal_state'].val);
const under = (/** @type {any} */ adapter, /** @type {string} */ id) =>
    Object.keys({ ...adapter.objects, ...adapter.states, ...adapter.nodeCache }).filter(k => k === id || k.startsWith(`${id}.`));

/**
 * Öffnet das Abmelden für Knoten 13.
 *
 * @param {any}    adapter Der Adapter
 * @param {FakeWs} ws      Fake-WebsocketController
 */
async function openRemoval(adapter, ws) {
    await sendCommand(adapter, 'startRemoval', { node: 13, mode: 'button' });
    await zwave(adapter, 2);
    await sendResult(adapter, ws, { success: true, result: { success: true } });
}

describe('main.js startRemoval and stopRemoval', () => {
    afterEach(cleanUp);

    it('removes a device: answer to the sender, objects, states and caches deleted, not marked before', async () => {
        const { adapter, ws } = await connectedAdapter();
        assert.ok(under(adapter, 'nodeID_013').length > 2);
        await openRemoval(adapter, ws);
        assert.deepStrictEqual(adapter.answers, [
            { to: 'system.adapter.test.0', command: 'startRemoval', message: { ok: true }, callback: { id: 5 } },
        ]);
        await sendEvent(adapter, { event: 'exclusion stopped' });
        await sendEvent(adapter, { event: 'node removed', node: nodeState(13), reason: 0 });
        await zwave(adapter, 0);
        const { step, end, removedId, removedName } = removalState(adapter);
        assert.deepStrictEqual([step, end, removedId, removedName], ['idle', 'removed', 'nodeID_013', 'Lamp 13']);
        assert.deepStrictEqual(under(adapter, 'nodeID_013'), []);
        assert.deepStrictEqual(Object.keys(adapter.deviceCache).filter(k => k.startsWith('nodeID_013')), []);
        assert.ok(under(adapter, 'nodeID_007').length > 2, 'the other device is untouched');
        assert.deepStrictEqual(adapter.logs.error, []);
    });

    it('a new device with the same number is created completely', async () => {
        const { adapter, ws } = await connectedAdapter();
        const before = under(adapter, 'nodeID_013').sort();
        await openRemoval(adapter, ws);
        await sendEvent(adapter, { event: 'node removed', node: nodeState(13), reason: 0 });
        await zwave(adapter, 0);
        await startState(adapter);
        assert.deepStrictEqual(under(adapter, 'nodeID_013').sort(), before);
        assert.strictEqual(adapter.objects.nodeID_013.common.name, 'Lamp 13');
    });

    it('another device left: kept and marked, its name from before is in the state', async () => {
        const { adapter, ws } = await connectedAdapter();
        await openRemoval(adapter, ws);
        await sendEvent(adapter, { event: 'node removed', node: nodeState(7), reason: 0 });
        await zwave(adapter, 0);
        const { end, node, removed, removedName } = removalState(adapter);
        assert.deepStrictEqual([end, node, removed, removedName], ['other', 13, 7, 'Lamp 7']);
        assert.strictEqual(adapter.objects.nodeID_007.common.name, 'Node is Deleted');
        assert.strictEqual(adapter.states['nodeID_007.status'].val, 'dead');
        assert.strictEqual(adapter.objects.nodeID_013.common.name, 'Lamp 13');
    });

    it('the marked device is paired again with the same number: created new, without the mark', async () => {
        const { adapter, ws } = await connectedAdapter();
        await openRemoval(adapter, ws);
        await sendEvent(adapter, { event: 'node removed', node: nodeState(7), reason: 0 });
        await zwave(adapter, 0);
        adapter.objects['nodeID_007.oldValue'] = { type: 'state', common: {} };
        await sendEvent(adapter, { event: 'node added', node: { nodeId: 7 }, result: {} });
        await sendEvent(adapter, { source: 'node', event: 'ready', nodeId: 7, nodeState: nodeState(7) });
        assert.strictEqual(adapter.objects.nodeID_007.common.name, 'Lamp 7');
        assert.strictEqual(adapter.states['nodeID_007.ready'].val, true);
        assert.strictEqual(adapter.objects['nodeID_007.oldValue'], undefined);
    });

    it('"node added" for a device without the mark keeps its objects', async () => {
        const { adapter } = await connectedAdapter();
        const before = under(adapter, 'nodeID_007');
        await sendEvent(adapter, { event: 'node added', node: { nodeId: 7 }, result: {} });
        assert.deepStrictEqual(under(adapter, 'nodeID_007'), before);
    });

    it('a failed node: removed by Z-Wave JS, or kept with the reason', async () => {
        const { adapter, ws } = await connectedAdapter();
        await sendCommand(adapter, 'startRemoval', { node: 13, mode: 'gone' });
        assert.strictEqual(ws.sent[ws.sent.length - 1].command, 'controller.remove_failed_node');
        await sendResult(adapter, ws, { success: false, zwaveErrorCodeName: 'RemoveFailedNode_NodeOK' });
        assert.strictEqual(removalState(adapter).end, 'answers');
        assert.ok(under(adapter, 'nodeID_013').length > 2);
        await sendCommand(adapter, 'startRemoval', { node: 13, mode: 'gone' });
        await zwave(adapter, 3);
        await sendEvent(adapter, { event: 'node removed', node: nodeState(13), reason: 2 });
        await zwave(adapter, 0);
        await sendResult(adapter, ws, { success: true, result: {} });
        assert.strictEqual(removalState(adapter).end, 'removed');
        assert.deepStrictEqual(under(adapter, 'nodeID_013'), []);
        assert.deepStrictEqual(adapter.answers.map((/** @type {any} */ a) => a.message), [{ ok: true }, { ok: true }]);
    });

    it('inclusion and removal refuse each other', async () => {
        const { adapter, ws } = await connectedAdapter();
        await openRemoval(adapter, ws);
        const sentBefore = ws.sent.length;
        await adapter.onStateChange('zwavews.0.info.inclusion', { val: true, ack: false });
        assert.strictEqual(ws.sent.length, sentBefore);
        assert.strictEqual(JSON.parse(adapter.states['info.inclusion_state'].val).endReason, 'busy');
        await sendCommand(adapter, 'stopRemoval');
        await zwave(adapter, 0);
        assert.deepStrictEqual(adapter.answers[1].message, { ok: true });
        assert.strictEqual(removalState(adapter).end, 'stopped');

        await adapter.onStateChange('zwavews.0.info.inclusion', { val: true, ack: false });
        assert.strictEqual(ws.sent[ws.sent.length - 1].command, 'controller.begin_inclusion');
        await sendCommand(adapter, 'startRemoval', { node: 13, mode: 'button' });
        assert.deepStrictEqual(adapter.answers[2].message, { ok: false, error: 'busy' });
        assert.strictEqual(ws.sent[ws.sent.length - 1].command, 'controller.begin_inclusion');
    });

    it('before the adapter is ready: not_connected; without a callback nothing is sent back', async () => {
        const { adapter } = await connectedAdapter();
        const removal = adapter.removalController;
        adapter.removalController = null;
        await sendCommand(adapter, 'startRemoval', { node: 13, mode: 'button' });
        assert.deepStrictEqual(adapter.answers.map((/** @type {any} */ a) => a.message), [{ ok: false, error: 'not_connected' }]);
        adapter.removalController = removal;
        await adapter.onMessage({ command: 'stopRemoval', message: {}, from: 'system.adapter.test.0' });
        assert.strictEqual(adapter.answers.length, 1);
    });

    it('adapter stop: closes the exclusion and writes the end', async () => {
        const { adapter, ws } = await connectedAdapter();
        await openRemoval(adapter, ws);
        await new Promise(resolve => adapter.onUnload(resolve));
        assert.strictEqual(ws.sent[ws.sent.length - 1].command, 'controller.stop_exclusion');
        assert.deepStrictEqual([removalState(adapter).step, removalState(adapter).end], ['idle', 'disconnected']);
        assert.strictEqual(adapter.removalController.timer, null);
    });
});
