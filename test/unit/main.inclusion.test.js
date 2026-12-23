'use strict';

/**
 * Verdrahtung von main.js zum InclusionController, mit dem echten main.js.
 * Ersetzt wird nur @iobroker/adapter-core (FakeAdapter); Z-Wave JS ist ein Fake-WebsocketController.
 * Teil 1: onReady, messageParse (Startzustand, Ergebnisse, Events) und onStateChange geben weiter.
 * Teil 2: WebSocket close und onUnload schließen das Anlernen.
 * Teil 3: close() läuft im selben Mutex wie messageParse.
 */

const assert = require('assert');
const { describe, it, afterEach } = require('mocha');
const path = require('path');
const { EventEmitter } = require('events');
const { WebsocketController } = require('../../lib/websocketController');

const corePath = require.resolve('@iobroker/adapter-core');
const mainPath = path.join(__dirname, '../../main.js');

class FakeAdapter {
    /** @param {object} options Optionen aus main.js */
    constructor(options) {
        this.options = options;
        this.config = {
            connectionType: 'ws',
            // leer: onReady baut keine echte WebSocket-Verbindung auf
            wsServerIP: '',
            newTypeEvent: true,
            showNodeInfoMessage: false,
        };
        this.namespace = 'zwavews.0';
        this.name = 'zwavews';
        this.instance = 0;
        /** @type {Record<string, string[]>} */
        this.logs = { info: [], warn: [], error: [], debug: [] };
        this.log = {
            /** @param {string} m Meldung */
            info: m => this.logs.info.push(String(m)),
            /** @param {string} m Meldung */
            warn: m => this.logs.warn.push(String(m)),
            /** @param {string} m Meldung */
            error: m => this.logs.error.push(String(m)),
            /** @param {string} m Meldung */
            debug: m => this.logs.debug.push(String(m)),
        };
        /** @type {Record<string, {val: any, ack: boolean}>} */
        this.states = { 'info.sendMessageAllowed': { val: true, ack: true } };
        /** @type {Array<{id: string, val: any, ack: boolean}>} */
        this.writes = [];
        /** @type {string[]} */
        this.subscribed = [];
        /** @type {string[]} */
        this.objectsCreated = [];
        // true: jeder State-Zugriff wartet einen setImmediate-Schritt (macht Verzahnungen sichtbar)
        this.slow = false;
    }
    on() {}
    async waitIfSlow() {
        if (this.slow) {
            await new Promise(resolve => setImmediate(resolve));
        }
    }
    /**
     * @param {string} id  State-ID
     * @param {any}    val Wert
     * @param {boolean} ack Bestätigt
     */
    async setStateAsync(id, val, ack) {
        await this.waitIfSlow();
        this.writes.push({ id, val, ack });
        this.states[id] = { val, ack };
    }
    /**
     * @param {string} id  State-ID
     * @param {any}    val Wert
     * @param {boolean} ack Bestätigt
     */
    async setStateChangedAsync(id, val, ack) {
        await this.waitIfSlow();
        const s = this.states[id];
        if (s && s.val === val && s.ack === ack) {
            return;
        }
        this.writes.push({ id, val, ack });
        this.states[id] = { val, ack };
    }
    /**
     * @param {string} id  State-ID
     * @param {any}    val Wert
     * @param {boolean} ack Bestätigt
     */
    setStateChanged(id, val, ack) {
        return this.setStateChangedAsync(id, val, ack);
    }
    async getObjectAsync() {
        return null;
    }
    /** @param {string} id State-ID */
    async getStateAsync(id) {
        await this.waitIfSlow();
        return this.states[id] || null;
    }
    async getStatesAsync() {
        return {};
    }
    /** @param {string} id State-ID */
    subscribeStates(id) {
        this.subscribed.push(id);
    }
    /** @param {string} id Objekt-ID */
    async setObjectNotExistsAsync(id) {
        this.objectsCreated.push(id);
    }
}

class FakeWs {
    constructor() {
        this.open = true;
        /** @type {any[]} */
        this.sent = [];
        this.closed = false;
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
        this.closed = true;
    }
}

/** @type {Record<string, any>} */
const savedModules = {};

/**
 * @param {string} modulePath Aufgelöster Pfad des Moduls
 * @param {object} exports    Ersatz für module.exports
 */
function stubModule(modulePath, exports) {
    if (!(modulePath in savedModules)) {
        savedModules[modulePath] = require.cache[modulePath];
    }
    // @ts-expect-error: nur die von require genutzten Felder
    require.cache[modulePath] = { id: modulePath, filename: modulePath, loaded: true, exports };
}

function restoreModules() {
    delete require.cache[mainPath];
    for (const modulePath of Object.keys(savedModules)) {
        if (savedModules[modulePath]) {
            require.cache[modulePath] = savedModules[modulePath];
        } else {
            delete require.cache[modulePath];
        }
        delete savedModules[modulePath];
    }
}

/** @type {any} */
let current = null;
const originalInit = WebsocketController.prototype.initWsClient;

/** @returns {Promise<any>} Der Adapter aus main.js auf Basis von FakeAdapter, nach onReady */
async function createAdapter() {
    stubModule(corePath, { Adapter: FakeAdapter });
    delete require.cache[mainPath];
    const create = require(mainPath);
    const adapter = create({});
    current = adapter;
    await adapter.onReady();
    return adapter;
}

/**
 * Adapter nach onReady, verbunden: Fake-WebsocketController und Startzustand von Z-Wave JS.
 *
 * @returns {Promise<{adapter: any, ws: FakeWs}>} Adapter und Fake-WebsocketController
 */
async function connectedAdapter() {
    const adapter = await createAdapter();
    const ws = new FakeWs();
    adapter.websocketController = ws;
    await adapter.messageParse(
        JSON.stringify({
            type: 'result',
            success: true,
            result: { state: { controller: { inclusionState: 0 }, nodes: [] } },
        }),
    );
    adapter.writes.length = 0;
    return { adapter, ws };
}

/** @param {any} adapter Der Adapter */
function messages(adapter) {
    return adapter.writes
        .filter((/** @type {any} */ w) => w.id === 'info.inclusion_message')
        .map((/** @type {any} */ w) => w.val);
}

/**
 * @param {any}    adapter Der Adapter
 * @param {object} event   Das Event
 */
function sendEvent(adapter, event) {
    return adapter.messageParse(JSON.stringify({ type: 'event', event }));
}

/**
 * @param {any}    adapter Der Adapter
 * @param {FakeWs} ws      Der Fake-WebsocketController
 * @param {object} fields  Felder der Antwort
 */
function answerLast(adapter, ws, fields) {
    const last = ws.sent[ws.sent.length - 1];
    return adapter.messageParse(JSON.stringify({ type: 'result', messageId: last.messageId, ...fields }));
}

/** Wartet, bis anstehende Promise- und setImmediate-Schritte gelaufen sind. */
async function settle() {
    for (let i = 0; i < 30; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
}

afterEach(() => {
    WebsocketController.prototype.initWsClient = originalInit;
    if (current && current.inclusionController) {
        current.inclusionController.allTimerClear();
    }
    if (current && current.websocketController && typeof current.websocketController.allTimerClear === 'function') {
        current.websocketController.allTimerClear();
    }
    current = null;
    restoreModules();
});

describe('main.js inclusion wiring', () => {
    describe('onReady, messageParse, onStateChange', () => {
        it('onReady creates the controller, resets a stale open switch and subscribes the inclusion states', async () => {
            stubModule(corePath, { Adapter: FakeAdapter });
            delete require.cache[mainPath];
            const adapter = require(mainPath)({});
            current = adapter;
            adapter.states['info.inclusion'] = { val: true, ack: true };
            adapter.states['info.inclusion_deadline'] = { val: 1234567, ack: true };
            await adapter.onReady();
            assert.ok(adapter.inclusionController, 'controller created');
            assert.strictEqual(adapter.inclusionController.deadline, 1234567, 'stored deadline read back before the start state');
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(adapter), ['Inclusion state unknown: adapter restarted']);
            assert.ok(adapter.subscribed.includes('info.inclusion'));
            assert.ok(adapter.subscribed.includes('info.inclusion_pin'));
            assert.ok(adapter.subscribed.includes('info.inclusion_security'));
        });

        it('onReady reads the last info.inclusion_state back and closes it', async () => {
            stubModule(corePath, { Adapter: FakeAdapter });
            delete require.cache[mainPath];
            const adapter = require(mainPath)({});
            current = adapter;
            const last = { v: 1, step: 'open', security: 's2', endsAt: 5, dsk: '', end: 'none', endReason: '' };
            const device = { node: 12, id: 'nodeID_012', step: 'reading' };
            adapter.states['info.inclusion_state'] = { val: JSON.stringify({ ...last, devices: [device] }), ack: true };
            adapter.states['info.inclusion_security'] = { val: 's2', ack: true };
            await adapter.onReady();
            const now = JSON.parse(adapter.states['info.inclusion_state'].val);
            assert.deepStrictEqual([now.step, now.endsAt, now.end], ['idle', 0, 'disconnected']);
            assert.deepStrictEqual(now.devices, [device]);
            assert.deepStrictEqual(adapter.states['info.inclusion_security'], { val: 'default', ack: true });
        });

        it('info.inclusion_security write reaches the controller and sets the strategy', async () => {
            const { adapter, ws } = await connectedAdapter();
            adapter.states['info.inclusion_security'] = { val: 's0', ack: false };
            await adapter.onStateChange('zwavews.0.info.inclusion_security', { val: 's0', ack: false });
            assert.deepStrictEqual(adapter.states['info.inclusion_security'], { val: 's0', ack: true });
            await adapter.onStateChange('zwavews.0.info.inclusion', { val: true, ack: false });
            assert.deepStrictEqual(ws.sent[0].options, { strategy: 3 });
            await adapter.onStateChange('zwavews.0.info.inclusion_security', { val: 'x', ack: false });
            assert.deepStrictEqual(adapter.states['info.inclusion_security'], { val: 's0', ack: true });
        });

        it('a device is ready in info.inclusion_state only after its objects are created ("ready" and start state)', async () => {
            for (const from of ['ready event', 'start state']) {
                const { adapter } = await connectedAdapter();
                const step = () => JSON.parse(adapter.states['info.inclusion_state'].val).devices[0].step;
                await sendEvent(adapter, { source: 'controller', event: 'inclusion state changed', state: 1 });
                await sendEvent(adapter, { source: 'controller', event: 'node found', node: { nodeId: 12 } });
                assert.strictEqual(step(), 'found');
                await sendEvent(adapter, { source: 'controller', event: 'inclusion state changed', state: 0 });
                await sendEvent(adapter, { source: 'controller', event: 'node added', node: { nodeId: 12 }, result: {} });
                /** @type {string[]} */
                const seen = [];
                adapter.helper.createNode = async (/** @type {string} */ id) => {
                    seen.push(`${id} ${step()}`);
                };
                const nodeState = { nodeId: 12, ready: true, highestSecurityClass: 1, values: [] };
                if (from === 'ready event') {
                    await sendEvent(adapter, { source: 'node', event: 'ready', nodeId: 12, nodeState });
                } else {
                    // wie nach einem Verbindungsabbruch: der nächste Startzustand wird wieder ausgewertet
                    adapter.allNodesCreated = false;
                    await adapter.messageParse(
                        JSON.stringify({
                            type: 'result',
                            success: true,
                            result: { state: { controller: { inclusionState: 0 }, nodes: [{ ...nodeState, ready: false }] } },
                        }),
                    );
                    assert.strictEqual(step(), 'secured', 'in the start state, but not ready yet');
                    adapter.allNodesCreated = false;
                    await adapter.messageParse(
                        JSON.stringify({
                            type: 'result',
                            success: true,
                            result: { state: { controller: { inclusionState: 0 }, nodes: [nodeState] } },
                        }),
                    );
                }
                assert.match(seen[seen.length - 1], /12 secured$/, from);
                assert.strictEqual(step(), 'ready', from);
                assert.deepStrictEqual(
                    adapter.logs.warn.filter((/** @type {string} */ w) => w.startsWith('New type event')),
                    [],
                );
                assert.deepStrictEqual(adapter.logs.error, []);
            }
        });

        it('the start_listening result passes the start state to the controller', async () => {
            const adapter = await createAdapter();
            adapter.websocketController = new FakeWs();
            await adapter.messageParse(
                JSON.stringify({
                    type: 'result',
                    success: true,
                    result: { state: { controller: { inclusionState: 1 }, nodes: [] } },
                }),
            );
            assert.strictEqual(adapter.inclusionController.connected, true);
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: true, ack: true });
            assert.strictEqual(adapter.allNodesCreated, true);
        });

        it('info.inclusion write is handled before all nodes are created', async () => {
            const adapter = await createAdapter();
            adapter.writes.length = 0;
            assert.strictEqual(adapter.allNodesCreated, false);
            await adapter.onStateChange('zwavews.0.info.inclusion', { val: true, ack: false });
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(adapter), ['Inclusion failed: no connection to Z-Wave JS']);
        });

        it('a full inclusion through main.js: start, own result consumed, S2 grant and PIN, joined, closed', async () => {
            const { adapter, ws } = await connectedAdapter();

            await adapter.onStateChange('zwavews.0.info.inclusion', { val: true, ack: false });
            assert.strictEqual(ws.sent[0].command, 'controller.begin_inclusion');
            await sendEvent(adapter, { source: 'controller', event: 'inclusion started', strategy: 0 });
            await sendEvent(adapter, { source: 'controller', event: 'inclusion state changed', state: 1 });
            await answerLast(adapter, ws, { success: true, result: { success: true } });
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: true, ack: true });
            assert.deepStrictEqual(adapter.states['info.inclusion_timeout'], { val: 240, ack: true });
            assert.ok(
                !adapter.writes.some((/** @type {any} */ w) => w.id === 'info.debugmessages'),
                'own result consumed',
            );

            await sendEvent(adapter, { source: 'controller', event: 'inclusion state changed', state: 3 });
            await sendEvent(adapter, {
                source: 'controller',
                event: 'grant security classes',
                requested: { securityClasses: [1], clientSideAuth: false },
            });
            assert.strictEqual(ws.sent[1].command, 'controller.grant_security_classes');
            await sendEvent(adapter, {
                source: 'controller',
                event: 'validate dsk and enter pin',
                dsk: '-23456-34567',
            });
            await adapter.onStateChange('zwavews.0.info.inclusion_pin', { val: '12345', ack: false });
            assert.strictEqual(ws.sent[2].command, 'controller.validate_dsk_and_enter_pin');
            assert.strictEqual(ws.sent[2].pin, '12345');
            assert.deepStrictEqual(adapter.states['info.inclusion_pin'], { val: '', ack: true });

            await sendEvent(adapter, { source: 'controller', event: 'node added', node: { nodeId: 12 }, result: {} });
            await sendEvent(adapter, { source: 'node', event: 'interview started', nodeId: 12, args: {} });
            await sendEvent(adapter, { source: 'controller', event: 'inclusion state changed', state: 0 });

            assert.deepStrictEqual(messages(adapter), [
                'Inclusion open for 240 seconds',
                'Inclusion closed',
                'Security classes granted: S2_Authenticated',
                'PIN required: enter the 5 digits missing from DSK _____-23456-34567',
                'PIN sent',
                'Device nodeID_012 joined',
                'Interview started: nodeID_012',
            ]);
            assert.deepStrictEqual(adapter.states['info.inclusion_status'], { val: 'started', ack: true });
            assert.deepStrictEqual(
                adapter.logs.warn.filter(w => w.startsWith('New type event')),
                [],
            );
            assert.deepStrictEqual(adapter.logs.error, []);
        });

        it('"node added" reads the real event (node.nodeId) and leaves object creation to "ready"', async () => {
            const { adapter } = await connectedAdapter();
            await sendEvent(adapter, { source: 'controller', event: 'node added', node: { nodeId: 12 }, result: {} });
            assert.ok(adapter.logs.info.includes('<zwavews> Node nodeID_012 added'));
            assert.deepStrictEqual(adapter.objectsCreated, []);
        });

        it('other writes before all nodes are created are still ignored', async () => {
            const adapter = await createAdapter();
            const ws = new FakeWs();
            adapter.websocketController = ws;
            adapter.writes.length = 0;
            await adapter.onStateChange('zwavews.0.nodeID_012.Binary_Switch.targetValue', { val: true, ack: false });
            assert.deepStrictEqual(adapter.writes, []);
            assert.deepStrictEqual(ws.sent, []);
        });
    });

    describe('closing hooks', () => {
        it('WebSocket close closes the inclusion', async () => {
            const { adapter, ws } = await connectedAdapter();
            await adapter.onStateChange('zwavews.0.info.inclusion', { val: true, ack: false });
            await answerLast(adapter, ws, { success: true, result: { success: true } });

            const fakeClient = new EventEmitter();
            WebsocketController.prototype.initWsClient = function () {
                this.wsClient = fakeClient;
                return fakeClient;
            };
            adapter.startWebsocket();
            fakeClient.emit('close');
            await settle();

            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(adapter.states['info.inclusion_timeout'], { val: 0, ack: true });
            assert.strictEqual(adapter.inclusionController.countdownTimer, null);
            assert.deepStrictEqual(messages(adapter).slice(-1), ['Inclusion state unknown: connection to Z-Wave JS lost']);
        });

        it('onUnload stops an inclusion the adapter opened and closes the switch', async () => {
            const { adapter, ws } = await connectedAdapter();
            await adapter.onStateChange('zwavews.0.info.inclusion', { val: true, ack: false });
            await answerLast(adapter, ws, { success: true, result: { success: true } });

            let called = false;
            await adapter.onUnload(() => {
                called = true;
            });
            assert.strictEqual(called, true);
            assert.strictEqual(ws.sent[1].command, 'controller.stop_inclusion');
            assert.ok(ws.closed, 'stop is sent before the connection closes');
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(adapter).slice(-1), ['Inclusion state unknown: adapter stopped']);
            const status = JSON.parse(adapter.states['info.inclusion_state'].val);
            assert.deepStrictEqual([status.step, status.endsAt, status.end], ['idle', 0, 'disconnected']);
            assert.strictEqual(adapter.inclusionController.unloaded, true);
        });
    });

    describe('mutex', () => {
        it('close waits for an event already in the messageParse queue (close wins)', async () => {
            const { adapter } = await connectedAdapter();
            adapter.slow = true;
            const parsing = sendEvent(adapter, { source: 'controller', event: 'inclusion state changed', state: 1 });
            const closing = adapter.closeInclusion('connection to Z-Wave JS lost');
            await Promise.all([parsing, closing]);
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(adapter), [
                'Inclusion open',
                'Inclusion state unknown: connection to Z-Wave JS lost',
            ]);
        });

        it('a write waits for an event already in the queue', async () => {
            const { adapter, ws } = await connectedAdapter();
            adapter.slow = true;
            const parsing = sendEvent(adapter, { source: 'controller', event: 'inclusion state changed', state: 1 });
            const writing = adapter.onStateChange('zwavews.0.info.inclusion', { val: true, ack: false });
            await Promise.all([parsing, writing]);
            // offen gemeldet, bevor das Schreiben ausgewertet wird: kein zweites begin_inclusion
            assert.strictEqual(ws.sent.length, 0);
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: true, ack: true });
        });
    });
});
