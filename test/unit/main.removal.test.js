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
    if (current && current.inclusionController) {
        current.inclusionController.allTimerClear();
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
