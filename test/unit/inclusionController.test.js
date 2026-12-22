'use strict';

/**
 * Unit-Tests für lib/inclusionController.js (Anlernen über info.inclusion).
 * Z-Wave JS wird durch einen Fake-WebsocketController ersetzt, der die gesendeten Befehle aufzeichnet.
 */

const assert = require('assert');
const { describe, it, afterEach } = require('mocha');
const { InclusionController, INCLUSION_TIME, STOP_RETRY_TIME } = require('../../lib/inclusionController');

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
}

class FakeAdapter {
    constructor() {
        /** @type {Record<string, {val: any, ack: boolean}>} */
        this.states = { 'info.sendMessageAllowed': { val: true, ack: true } };
        /** @type {Array<{id: string, val: any, ack: boolean}>} */
        this.writes = [];
        /** @type {string[]} */
        this.infos = [];
        this.log = {
            /** @param {string} m Meldung */
            info: m => this.infos.push(m),
            warn: () => {},
            error: () => {},
            debug: () => {},
        };
        this.websocketController = new FakeWs();
    }
    /**
     * @param {string} id  State-ID
     * @param {any}    val Wert
     * @param {boolean} ack Bestätigt
     */
    async setStateAsync(id, val, ack) {
        this.writes.push({ id, val, ack });
        this.states[id] = { val, ack };
    }
    /**
     * @param {string} id  State-ID
     * @param {any}    val Wert
     * @param {boolean} ack Bestätigt
     */
    async setStateChangedAsync(id, val, ack) {
        const s = this.states[id];
        if (s && s.val === val && s.ack === ack) {
            return;
        }
        this.writes.push({ id, val, ack });
        this.states[id] = { val, ack };
    }
    /** @param {string} id State-ID */
    async getStateAsync(id) {
        return this.states[id] || null;
    }
}

/** @type {InclusionController | null} */
let current = null;

/**
 * Controller mit Fake-Adapter und Uhr; Startzustand von Z-Wave JS: Anlernen geschlossen.
 *
 * @param {{connected?: boolean}} [opts] connected=false: noch kein Startzustand
 */
async function setup(opts = {}) {
    const adapter = new FakeAdapter();
    const clock = { t: 1_000_000 };
    const controller = new InclusionController(adapter, () => clock.t);
    current = controller;
    if (opts.connected !== false) {
        await controller.onStartState({ controller: { inclusionState: 0 } });
    }
    adapter.writes.length = 0;
    return { adapter, ws: adapter.websocketController, controller, clock };
}

/** @param {FakeAdapter} adapter Der Adapter */
function messages(adapter) {
    return adapter.writes.filter(w => w.id === 'info.inclusion_message').map(w => w.val);
}

/**
 * Antwort von Z-Wave JS auf den zuletzt gesendeten Befehl.
 *
 * @param {FakeWs} ws     Der Fake-WebsocketController
 * @param {object} fields Felder der Antwort (success, result, errorCode, …)
 */
function answer(ws, fields) {
    const last = ws.sent[ws.sent.length - 1];
    return { type: 'result', messageId: last.messageId, ...fields };
}

/**
 * Öffnet ein eigenes Anlernen (Schreiben auf info.inclusion, Erfolg von Z-Wave JS) und leert danach
 * die aufgezeichneten Befehle und Schreibvorgänge. Der Countdown wird in den Tests von Hand getickt.
 *
 * @param {{adapter: FakeAdapter, ws: FakeWs, controller: InclusionController}} rig Der Testaufbau
 */
async function openOwn(rig) {
    await rig.controller.onInclusionWrite(true);
    await rig.controller.onResult(answer(rig.ws, { success: true, result: { success: true } }));
    rig.controller.stopCountdown();
    rig.ws.sent.length = 0;
    rig.adapter.writes.length = 0;
}

/** @param {FakeAdapter} adapter Der Adapter */
function state(adapter) {
    const { val, ack } = adapter.states['info.inclusion_state'];
    assert.strictEqual(ack, true);
    return JSON.parse(val);
}

/** @param {FakeWs} ws Der Fake-WebsocketController */
function stops(ws) {
    return ws.sent.filter(m => m.command === 'controller.stop_inclusion');
}

afterEach(() => {
    if (current) {
        current.allTimerClear();
    }
    current = null;
});

describe('InclusionController', () => {
    describe('start (info.inclusion = true)', () => {
        it('sends begin_inclusion with the default strategy and does not ack before Z-Wave JS answers', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onInclusionWrite(true);
            assert.strictEqual(ws.sent.length, 1);
            assert.strictEqual(ws.sent[0].command, 'controller.begin_inclusion');
            assert.deepStrictEqual(ws.sent[0].options, { strategy: 0 });
            assert.ok(typeof ws.sent[0].messageId === 'string' && ws.sent[0].messageId.length > 0);
            assert.ok(!adapter.writes.some(w => w.id === 'info.inclusion'));
        });

        it('result success acks the switch, starts the 240 s countdown and says so', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onInclusionWrite(true);
            const own = await controller.onResult(answer(ws, { success: true, result: { success: true } }));
            assert.strictEqual(own, true);
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: true, ack: true });
            assert.deepStrictEqual(adapter.states['info.inclusion_timeout'], { val: INCLUSION_TIME, ack: true });
            assert.strictEqual(INCLUSION_TIME, 240);
            assert.ok(controller.countdownTimer, 'countdown runs');
            assert.deepStrictEqual(messages(adapter), ['Inclusion open for 240 seconds']);
        });

        it('event before the result opens once, with countdown', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onInclusionWrite(true);
            await controller.onEvent({ source: 'controller', event: 'inclusion state changed', state: 1 });
            await controller.onEvent({ source: 'controller', event: 'inclusion started', strategy: 0 });
            await controller.onResult(answer(ws, { success: true, result: { success: true } }));
            assert.deepStrictEqual(messages(adapter), ['Inclusion open for 240 seconds']);
            assert.ok(controller.countdownTimer, 'countdown runs');
        });

        it('is refused before Z-Wave JS sent its start state: switch back to false with the reason', async () => {
            const { adapter, ws, controller } = await setup({ connected: false });
            await controller.onInclusionWrite(true);
            assert.strictEqual(ws.sent.length, 0);
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(adapter), ['Inclusion failed: no connection to Z-Wave JS']);
        });

        it('is refused when the websocket is down: never buffered for later', async () => {
            const { adapter, ws, controller } = await setup();
            ws.open = false;
            await controller.onInclusionWrite(true);
            assert.strictEqual(ws.sent.length, 0);
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(adapter), ['Inclusion failed: no connection to Z-Wave JS']);
        });

        it('is refused when info.sendMessageAllowed is false', async () => {
            const { adapter, ws, controller } = await setup();
            adapter.states['info.sendMessageAllowed'] = { val: false, ack: true };
            await controller.onInclusionWrite(true);
            assert.strictEqual(ws.sent.length, 0);
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(adapter), [
                'Inclusion failed: sending to Z-Wave JS is switched off (info.sendMessageAllowed)',
            ]);
        });

        it('error result: switch back with the Z-Wave JS reason', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onInclusionWrite(true);
            await controller.onResult(
                answer(ws, { success: false, errorCode: 'zwave_error', zwaveErrorMessage: 'controller not ready' }),
            );
            await controller.onInclusionWrite(true);
            await controller.onResult(answer(ws, { success: false, errorCode: 'inclusion_already_in_progress' }));
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(adapter), [
                'Inclusion failed: controller not ready',
                'Inclusion failed: inclusion_already_in_progress',
            ]);
            assert.strictEqual(controller.countdownTimer, null);
        });

        it('controller answers false (busy): switch back with the reason', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onInclusionWrite(true);
            await controller.onResult(answer(ws, { success: true, result: { success: false } }));
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(adapter), [
                'Inclusion failed: Z-Wave JS did not start inclusion (controller busy)',
            ]);
        });

        it('a second write while the first request is pending sends nothing more', async () => {
            const { ws, controller } = await setup();
            await controller.onInclusionWrite(true);
            await controller.onInclusionWrite(true);
            assert.strictEqual(ws.sent.length, 1);
        });

        it('already open (opened outside the adapter): acks true, sends nothing', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onEvent({ source: 'controller', event: 'inclusion state changed', state: 1 });
            adapter.writes.length = 0;
            await controller.onInclusionWrite(true);
            assert.strictEqual(ws.sent.length, 0);
            assert.deepStrictEqual(adapter.writes, [{ id: 'info.inclusion', val: true, ack: true }]);
        });
    });

    describe('countdown and stop', () => {
        it('at 0 the adapter sends stop_inclusion; the stop result closes it', async () => {
            const { adapter, ws, controller, clock } = await setup();
            await controller.onInclusionWrite(true);
            await controller.onResult(answer(ws, { success: true, result: { success: true } }));
            controller.stopCountdown(); // Ticks hier von Hand

            clock.t += 100_500;
            await controller.countdownTick();
            assert.deepStrictEqual(adapter.states['info.inclusion_timeout'], { val: 140, ack: true });
            assert.strictEqual(ws.sent.length, 1);

            clock.t += 140_000;
            await controller.countdownTick();
            assert.deepStrictEqual(adapter.states['info.inclusion_timeout'], { val: 0, ack: true });
            assert.strictEqual(ws.sent.length, 2);
            assert.strictEqual(ws.sent[1].command, 'controller.stop_inclusion');

            await controller.onResult(answer(ws, { success: true, result: { success: true } }));
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(adapter), ['Inclusion open for 240 seconds', 'Inclusion closed']);
        });

        it('write false sends stop_inclusion; Z-Wave JS closing acks false', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onInclusionWrite(true);
            await controller.onResult(answer(ws, { success: true, result: { success: true } }));
            await controller.onInclusionWrite(false);
            assert.strictEqual(ws.sent[1].command, 'controller.stop_inclusion');
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: true, ack: true });
            await controller.onEvent({ source: 'controller', event: 'inclusion stopped' });
            await controller.onResult(answer(ws, { success: true, result: { success: true } }));
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(adapter.states['info.inclusion_timeout'], { val: 0, ack: true });
            assert.strictEqual(controller.countdownTimer, null);
            assert.deepStrictEqual(messages(adapter), ['Inclusion open for 240 seconds', 'Inclusion closed']);
        });

        it('write false while closed: acks false, sends nothing', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onInclusionWrite(false);
            assert.strictEqual(ws.sent.length, 0);
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(adapter), []);
        });

        it('stop refused: switch back to open with the reason', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onInclusionWrite(true);
            await controller.onResult(answer(ws, { success: true, result: { success: true } }));
            await controller.onInclusionWrite(false);
            await controller.onResult(answer(ws, { success: false, errorCode: 'unknown_error' }));
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: true, ack: true });
            assert.strictEqual(messages(adapter)[1], 'Inclusion failed: unknown_error');
        });
    });

    describe('own deadline survives a lost connection, a restart and a refused stop', () => {
        it('the deadline is kept in info.inclusion_deadline while open and cleared when Z-Wave JS closes', async () => {
            const rig = await setup();
            const { adapter, controller, clock } = rig;
            await rig.controller.onInclusionWrite(true);
            await rig.controller.onResult(answer(rig.ws, { success: true, result: { success: true } }));
            rig.controller.stopCountdown();
            assert.deepStrictEqual(adapter.states['info.inclusion_deadline'], { val: clock.t + INCLUSION_TIME * 1000, ack: true });
            await controller.onEvent({ source: 'controller', event: 'inclusion stopped' });
            assert.deepStrictEqual(adapter.states['info.inclusion_deadline'], { val: 0, ack: true });
        });

        it('still open after a reconnect: stopped at once, never taken over as own (key questions went to the old connection)', async () => {
            const rig = await setup();
            const { adapter, ws, controller, clock } = rig;
            await openOwn(rig);
            clock.t += 30_000;
            await controller.close('connection to Z-Wave JS lost');
            assert.strictEqual(controller.countdownTimer, null);
            assert.ok(controller.deadline > 0, 'deadline kept');
            clock.t += 60_000;
            await controller.onStartState({ controller: { inclusionState: 1 } });
            controller.stopCountdown();
            assert.strictEqual(stops(ws).length, 1, 'stop sent at once');
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: true, ack: true });
            assert.deepStrictEqual(adapter.states['info.inclusion_timeout'], { val: 0, ack: true });
            assert.strictEqual(controller.ownInclusion, false);

            // eine Schlüsselfrage auf der neuen Verbindung gehört nicht zum eigenen Anlernen
            await controller.onEvent({ source: 'controller', event: 'grant security classes', requested: { securityClasses: [1] } });
            await controller.onEvent({ source: 'controller', event: 'validate dsk and enter pin', dsk: '-23456' });
            assert.strictEqual(ws.sent.length, 1);
            assert.strictEqual(controller.pinRequested, false);

            await controller.onResult(answer(ws, { success: true, result: { success: true } }));
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.strictEqual(controller.deadline, 0);
            assert.deepStrictEqual(adapter.states['info.inclusion_deadline'], { val: 0, ack: true });
            assert.deepStrictEqual(messages(adapter), [
                'Inclusion state unknown: connection to Z-Wave JS lost',
                'Inclusion still open after a reconnect or restart: closing it',
                'Inclusion closed',
            ]);
        });

        it('a restart of the adapter: the stored deadline is read back and a still open inclusion is stopped at once', async () => {
            const rig = await setup();
            await openOwn(rig);
            await rig.controller.close('connection to Z-Wave JS lost');
            rig.controller.allTimerClear();

            // neuer Prozess: nur die States bleiben
            const adapter = rig.adapter;
            adapter.websocketController = new FakeWs();
            const restarted = new InclusionController(adapter, () => rig.clock.t);
            current = restarted;
            await restarted.restoreDeadline();
            await restarted.close('adapter restarted');
            await restarted.onStartState({ controller: { inclusionState: 1 } });
            restarted.stopCountdown();
            assert.strictEqual(stops(adapter.websocketController).length, 1);
            assert.strictEqual(restarted.ownInclusion, false);
            assert.strictEqual(messages(adapter).slice(-1)[0], 'Inclusion still open after a reconnect or restart: closing it');

            // und wenn Z-Wave JS es nach dem Neustart geschlossen meldet, endet die gespeicherte Frist
            const again = new InclusionController(adapter, () => rig.clock.t);
            current = again;
            await again.restoreDeadline();
            assert.ok(again.deadline > 0);
            await again.close('adapter restarted');
            await again.onStartState({ controller: { inclusionState: 0 } });
            assert.strictEqual(again.deadline, 0);
            assert.deepStrictEqual(adapter.states['info.inclusion_deadline'], { val: 0, ack: true });
        });

        it('deadline passed during the outage: stop sent at once after the reconnect', async () => {
            const rig = await setup();
            const { adapter, ws, controller, clock } = rig;
            await openOwn(rig);
            await controller.close('connection to Z-Wave JS lost');
            clock.t += 20 * 60_000;
            await controller.onStartState({ controller: { inclusionState: 1 } });
            assert.strictEqual(stops(ws).length, 1);
            assert.deepStrictEqual(adapter.states['info.inclusion_timeout'], { val: 0, ack: true });
            assert.strictEqual(messages(adapter)[1], 'Inclusion still open after a reconnect or restart: closing it');
        });

        it('closed after a reconnect: the deadline ends; a later foreign inclusion gets no countdown', async () => {
            const rig = await setup();
            const { adapter, controller } = rig;
            await openOwn(rig);
            await controller.close('connection to Z-Wave JS lost');
            await controller.onStartState({ controller: { inclusionState: 0 } });
            assert.strictEqual(controller.deadline, 0);
            assert.deepStrictEqual(adapter.states['info.inclusion_deadline'], { val: 0, ack: true });
            await controller.onEvent({ source: 'controller', event: 'inclusion started', strategy: 0 });
            assert.strictEqual(controller.countdownTimer, null);
            assert.deepStrictEqual(adapter.states['info.inclusion_timeout'], { val: 0, ack: true });
        });

        it('a refused or unanswered stop at the deadline is tried again every STOP_RETRY_TIME seconds until Z-Wave JS closes', async () => {
            const rig = await setup();
            const { adapter, ws, controller, clock } = rig;
            await openOwn(rig);
            clock.t += INCLUSION_TIME * 1000;
            await controller.countdownTick();
            assert.strictEqual(stops(ws).length, 1);
            await controller.onResult(answer(ws, { success: false, errorCode: 'unknown_error' }));
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: true, ack: true });
            assert.ok(controller.deadline > 0, 'deadline kept');

            clock.t += (STOP_RETRY_TIME - 1) * 1000;
            await controller.countdownTick();
            assert.strictEqual(stops(ws).length, 1, 'not before STOP_RETRY_TIME');
            clock.t += 1000;
            await controller.countdownTick();
            assert.strictEqual(stops(ws).length, 2);
            // eine weitere Ablehnung wird nicht noch einmal gemeldet
            await controller.onResult(answer(ws, { success: false, errorCode: 'unknown_error' }));
            assert.strictEqual(messages(adapter).filter(m => m === 'Inclusion failed: unknown_error').length, 1);
            // auch ohne Antwort auf eine Anfrage folgt ein weiterer Versuch
            clock.t += STOP_RETRY_TIME * 1000;
            await controller.countdownTick();
            assert.strictEqual(stops(ws).length, 3);
            clock.t += STOP_RETRY_TIME * 1000;
            await controller.countdownTick();
            assert.strictEqual(stops(ws).length, 4);

            await controller.onEvent({ source: 'controller', event: 'inclusion stopped' });
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.strictEqual(controller.deadline, 0);
            clock.t += STOP_RETRY_TIME * 1000;
            await controller.countdownTick();
            assert.strictEqual(stops(ws).length, 4);
        });

        it('a stop written on info.inclusion is always reported when refused, also after a refused stop at the deadline', async () => {
            const rig = await setup();
            const { adapter, ws, controller, clock } = rig;
            await openOwn(rig);
            clock.t += INCLUSION_TIME * 1000;
            await controller.countdownTick();
            await controller.onResult(answer(ws, { success: false, errorCode: 'unknown_error' }));
            await controller.onInclusionWrite(false);
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: true, ack: true });
            adapter.states['info.inclusion'] = { val: false, ack: false };
            await controller.onResult(answer(ws, { success: false, errorCode: 'other_error' }));
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: true, ack: true });
            assert.strictEqual(messages(adapter).slice(-1)[0], 'Inclusion failed: other_error');
        });

        it('the deadline is stored when begin_inclusion is sent, before Z-Wave JS answers; a refused or unsent begin clears it', async () => {
            const { adapter, ws, controller, clock } = await setup();
            await controller.onInclusionWrite(true);
            assert.deepStrictEqual(adapter.states['info.inclusion_deadline'], { val: clock.t + INCLUSION_TIME * 1000, ack: true });
            await controller.onResult(answer(ws, { success: true, result: { success: false } }));
            assert.deepStrictEqual(adapter.states['info.inclusion_deadline'], { val: 0, ack: true });
            assert.strictEqual(controller.deadline, 0);

            ws.open = false;
            await controller.onInclusionWrite(true);
            assert.deepStrictEqual(adapter.states['info.inclusion_deadline'], { val: 0, ack: true });
        });

        it('a start that cannot be sent while the connection is lost keeps the deadline of the own inclusion', async () => {
            const rig = await setup();
            const { adapter, ws, controller } = rig;
            await openOwn(rig);
            const deadline = controller.deadline;
            await controller.close('connection to Z-Wave JS lost');
            ws.open = false;
            await controller.onInclusionWrite(true);
            assert.strictEqual(ws.sent.length, 0);
            assert.strictEqual(controller.deadline, deadline);
            assert.deepStrictEqual(adapter.states['info.inclusion_deadline'], { val: deadline, ack: true });
            assert.strictEqual(messages(adapter).slice(-1)[0], 'Inclusion failed: no connection to Z-Wave JS');

            // nach dem Wiederverbinden meldet Z-Wave JS das alte Anlernen noch offen: es wird sofort beendet
            ws.open = true;
            await controller.onStartState({ controller: { inclusionState: 1 } });
            controller.stopCountdown();
            assert.strictEqual(stops(ws).length, 1, 'stop sent at once');
            assert.strictEqual(messages(adapter).slice(-1)[0], 'Inclusion still open after a reconnect or restart: closing it');
        });

        it('a stop that could not be sent at the deadline is tried again', async () => {
            const rig = await setup();
            const { ws, controller, clock } = rig;
            await openOwn(rig);
            ws.open = false;
            clock.t += INCLUSION_TIME * 1000;
            await controller.countdownTick();
            assert.strictEqual(stops(ws).length, 0);
            ws.open = true;
            clock.t += STOP_RETRY_TIME * 1000;
            await controller.countdownTick();
            assert.strictEqual(stops(ws).length, 1);
        });
    });

    describe('state reported by Z-Wave JS', () => {
        it('a found device (state Busy) closes inclusion and stops the countdown', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onInclusionWrite(true);
            await controller.onResult(answer(ws, { success: true, result: { success: true } }));
            await controller.onEvent({ source: 'controller', event: 'inclusion state changed', state: 3 });
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(adapter.states['info.inclusion_timeout'], { val: 0, ack: true });
            assert.strictEqual(controller.countdownTimer, null);
            assert.deepStrictEqual(messages(adapter), ['Inclusion open for 240 seconds', 'Inclusion closed']);
        });

        it('opened outside the adapter: "Inclusion open" without countdown', async () => {
            const { adapter, controller } = await setup();
            await controller.onEvent({ source: 'controller', event: 'inclusion started', strategy: 0 });
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: true, ack: true });
            assert.deepStrictEqual(adapter.states['info.inclusion_timeout'], { val: 0, ack: true });
            assert.strictEqual(controller.countdownTimer, null);
            assert.deepStrictEqual(messages(adapter), ['Inclusion open']);
        });

        it('start state: Including opens (without countdown), Idle keeps it closed', async () => {
            const a = await setup({ connected: false });
            await a.controller.onStartState({ controller: { inclusionState: 1 } });
            assert.deepStrictEqual(a.adapter.states['info.inclusion'], { val: true, ack: true });
            assert.strictEqual(a.controller.countdownTimer, null);
            a.controller.allTimerClear();

            const b = await setup({ connected: false });
            await b.controller.onStartState({ controller: { inclusionState: 0 } });
            assert.deepStrictEqual(b.adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(b.adapter), []);
        });

        it('"inclusion failed" closes and reports the failure as the last message', async () => {
            const { adapter, controller } = await setup();
            await controller.onEvent({ source: 'controller', event: 'inclusion started', strategy: 0 });
            await controller.onEvent({ source: 'controller', event: 'inclusion failed' });
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(adapter), [
                'Inclusion open',
                'Inclusion closed',
                'Inclusion failed: reported by Z-Wave JS',
            ]);
        });

        it('ignores results of other commands', async () => {
            const { controller } = await setup();
            assert.strictEqual(await controller.onResult({ type: 'result', messageId: 'other', success: true }), false);
            assert.strictEqual(await controller.onResult({ type: 'result', success: true }), false);
        });
    });

    describe('S2 security', () => {
        it('grants the requested security classes with clientSideAuth false', async () => {
            const rig = await setup();
            const { adapter, ws, controller } = rig;
            await openOwn(rig);
            await controller.onEvent({
                source: 'controller',
                event: 'grant security classes',
                requested: { securityClasses: [1, 7], clientSideAuth: false },
            });
            assert.strictEqual(ws.sent.length, 1);
            assert.strictEqual(ws.sent[0].command, 'controller.grant_security_classes');
            assert.deepStrictEqual(ws.sent[0].inclusionGrant, { securityClasses: [1, 7], clientSideAuth: false });
            assert.deepStrictEqual(messages(adapter), ['Security classes granted: S2_Authenticated, S0_Legacy']);
        });

        it('PIN: the DSK event asks for it; 5 digits are sent and the state is cleared', async () => {
            const rig = await setup();
            const { adapter, ws, controller } = rig;
            await openOwn(rig);
            await controller.onEvent({
                source: 'controller',
                event: 'validate dsk and enter pin',
                dsk: '-23456-34567',
            });
            await controller.onPinWrite('12345');
            assert.strictEqual(ws.sent.length, 1);
            assert.strictEqual(ws.sent[0].command, 'controller.validate_dsk_and_enter_pin');
            assert.strictEqual(ws.sent[0].pin, '12345');
            assert.deepStrictEqual(adapter.states['info.inclusion_pin'], { val: '', ack: true });
            assert.deepStrictEqual(messages(adapter), [
                'PIN required: enter the 5 digits missing from DSK _____-23456-34567',
                'PIN sent',
            ]);
            assert.ok(!adapter.infos.some(m => m.includes('12345')), 'the PIN is not logged');
        });

        it('PIN rejected when none was asked for or not 5 digits; never sent', async () => {
            const rig = await setup();
            const { adapter, ws, controller } = rig;
            await openOwn(rig);
            await controller.onPinWrite('12345');
            await controller.onEvent({ source: 'controller', event: 'validate dsk and enter pin', dsk: '-23456' });
            await controller.onPinWrite('1234');
            await controller.onPinWrite('12a45');
            assert.strictEqual(ws.sent.length, 0);
            assert.deepStrictEqual(adapter.states['info.inclusion_pin'], { val: '', ack: true });
            assert.deepStrictEqual(messages(adapter), [
                'PIN rejected: no PIN requested',
                'PIN required: enter the 5 digits missing from DSK _____-23456',
                'PIN rejected: 5 digits required',
                'PIN rejected: 5 digits required',
            ]);
        });

        it('"inclusion aborted" is reported and ends the PIN request', async () => {
            const rig = await setup();
            const { adapter, ws, controller } = rig;
            await openOwn(rig);
            await controller.onEvent({ source: 'controller', event: 'validate dsk and enter pin', dsk: '-23456' });
            await controller.onEvent({ source: 'controller', event: 'inclusion aborted' });
            await controller.onPinWrite('12345');
            assert.strictEqual(ws.sent.length, 0);
            assert.deepStrictEqual(messages(adapter).slice(1), ['Inclusion aborted', 'PIN rejected: no PIN requested']);
        });
    });

    describe('S2 only for an inclusion the adapter opened', () => {
        it('keys and PIN are answered after Z-Wave JS closed the inclusion, until the device is added (order of a real secure inclusion)', async () => {
            const rig = await setup();
            const { adapter, ws, controller } = rig;
            await openOwn(rig);
            // Z-Wave JS schließt das Anlernen für das gefundene Gerät, erst danach fragt es Schlüssel und PIN
            await controller.onEvent({ source: 'controller', event: 'inclusion state changed', state: 3 });
            await controller.onEvent({ source: 'controller', event: 'inclusion stopped' });
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            await controller.onEvent({
                source: 'controller',
                event: 'grant security classes',
                requested: { securityClasses: [0, 1, 7], clientSideAuth: false },
            });
            await controller.onEvent({ source: 'controller', event: 'validate dsk and enter pin', dsk: '-23456-34567' });
            await controller.onPinWrite('12345');
            // Z-Wave JS meldet Idle direkt vor "node added"
            await controller.onEvent({ source: 'controller', event: 'inclusion state changed', state: 0 });
            await controller.onEvent({ source: 'controller', event: 'node added', node: { nodeId: 44 }, result: {} });
            assert.deepStrictEqual(
                ws.sent.map(m => m.command),
                ['controller.grant_security_classes', 'controller.validate_dsk_and_enter_pin'],
            );
            assert.deepStrictEqual(ws.sent[0].inclusionGrant, { securityClasses: [0, 1, 7], clientSideAuth: false });
            assert.deepStrictEqual(messages(adapter), [
                'Inclusion closed',
                'Security classes granted: S2_Unauthenticated, S2_Authenticated, S0_Legacy',
                'PIN required: enter the 5 digits missing from DSK _____-23456-34567',
                'PIN sent',
                'Device nodeID_044 joined',
            ]);

            // nach "node added" ist es nicht mehr das eigene Anlernen
            await controller.onEvent({ source: 'controller', event: 'grant security classes', requested: { securityClasses: [1] } });
            assert.strictEqual(ws.sent.length, 2);
        });

        it('an inclusion opened outside the adapter: no keys granted, no PIN asked or sent', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onEvent({ source: 'controller', event: 'inclusion started', strategy: 0 });
            await controller.onEvent({ source: 'controller', event: 'grant security classes', requested: { securityClasses: [0, 1, 2] } });
            await controller.onEvent({ source: 'controller', event: 'validate dsk and enter pin', dsk: '-23456' });
            await controller.onPinWrite('12345');
            assert.strictEqual(ws.sent.length, 0);
            assert.deepStrictEqual(messages(adapter), ['Inclusion open', 'PIN rejected: no PIN requested']);
            assert.ok(adapter.infos.some(m => m.includes('did not start: not answered')));
        });

        it('a foreign inclusion after an own one that ended without a device is not answered', async () => {
            const rig = await setup();
            const { ws, controller } = rig;
            await openOwn(rig);
            await controller.onEvent({ source: 'controller', event: 'inclusion stopped' });
            await controller.onEvent({ source: 'controller', event: 'inclusion started', strategy: 0 });
            await controller.onEvent({ source: 'controller', event: 'grant security classes', requested: { securityClasses: [1] } });
            assert.strictEqual(ws.sent.length, 0);
        });

        it('an own inclusion that ended without a device (Idle): later key and PIN questions are not answered', async () => {
            const rig = await setup();
            const { ws, controller } = rig;
            await openOwn(rig);
            await controller.onEvent({ source: 'controller', event: 'inclusion state changed', state: 0 });
            await controller.onEvent({ source: 'controller', event: 'inclusion stopped' });
            // z.B. ein Gerät, das ein zweiter Controller aufgenommen hat: ohne "inclusion started"
            await controller.onEvent({ source: 'controller', event: 'grant security classes', requested: { securityClasses: [1] } });
            await controller.onEvent({ source: 'controller', event: 'validate dsk and enter pin', dsk: '-23456' });
            assert.strictEqual(ws.sent.length, 0);
            assert.strictEqual(controller.pinRequested, false);
        });

        it('another client opened inclusion while our request was pending and ours was refused: not taken as own', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onInclusionWrite(true);
            const beginAnswer = answer(ws, { success: true, result: { success: false } });
            await controller.onEvent({ source: 'controller', event: 'inclusion started', strategy: 0 });
            await controller.onResult(beginAnswer);
            assert.strictEqual(controller.ownInclusion, false);
            assert.strictEqual(controller.deadline, 0);
            assert.strictEqual(controller.countdownTimer, null);
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: true, ack: true });
            assert.deepStrictEqual(adapter.states['info.inclusion_timeout'], { val: 0, ack: true });
            assert.deepStrictEqual(adapter.states['info.inclusion_deadline'], { val: 0, ack: true });
            await controller.onEvent({ source: 'controller', event: 'grant security classes', requested: { securityClasses: [1] } });
            assert.strictEqual(ws.sent.length, 1, 'only the begin request');
        });

        it('"inclusion aborted", "inclusion failed" and a lost connection end the own inclusion', async () => {
            for (const end of ['inclusion aborted', 'inclusion failed', 'close']) {
                const rig = await setup();
                await openOwn(rig);
                if (end === 'close') {
                    await rig.controller.close('connection to Z-Wave JS lost');
                    await rig.controller.onStartState({ controller: { inclusionState: 0 } });
                } else {
                    await rig.controller.onEvent({ source: 'controller', event: end });
                }
                await rig.controller.onEvent({ source: 'controller', event: 'grant security classes', requested: { securityClasses: [1] } });
                await rig.controller.onEvent({ source: 'controller', event: 'validate dsk and enter pin', dsk: '-23456' });
                assert.strictEqual(rig.ws.sent.length, 0, end);
                assert.strictEqual(rig.controller.pinRequested, false, end);
                rig.controller.allTimerClear();
            }
        });
    });

    describe('joined devices', () => {
        it('"node added" reports the device; low security is named', async () => {
            const { adapter, controller } = await setup();
            await controller.onEvent({ source: 'controller', event: 'node added', node: { nodeId: 12 }, result: {} });
            await controller.onEvent({
                source: 'controller',
                event: 'node added',
                node: { nodeId: 13 },
                result: { lowSecurity: true },
            });
            assert.deepStrictEqual(messages(adapter), [
                'Device nodeID_012 joined',
                'Device nodeID_013 joined, but security bootstrapping failed',
            ]);
        });

        it('interview messages only for devices joined in this connection; a retried failure stays silent', async () => {
            const { adapter, controller } = await setup();
            await controller.onEvent({ source: 'node', event: 'interview started', nodeId: 5, args: {} });
            await controller.onEvent({ source: 'controller', event: 'node added', node: { nodeId: 12 }, result: {} });
            await controller.onEvent({ source: 'node', event: 'interview started', nodeId: 12, args: {} });
            await controller.onEvent({
                source: 'node',
                event: 'interview failed',
                nodeId: 12,
                args: { isFinal: false },
            });
            await controller.onEvent({ source: 'node', event: 'interview completed', nodeId: 12, args: {} });
            await controller.onEvent({ source: 'node', event: 'interview started', nodeId: 12, args: {} });
            assert.deepStrictEqual(messages(adapter), [
                'Device nodeID_012 joined',
                'Interview started: nodeID_012',
                'Interview completed: nodeID_012',
            ]);
        });

        it('a final interview failure is reported', async () => {
            const { adapter, controller } = await setup();
            await controller.onEvent({ source: 'controller', event: 'node added', node: { nodeId: 7 }, result: {} });
            await controller.onEvent({ source: 'node', event: 'interview failed', nodeId: 7, args: { isFinal: true } });
            assert.deepStrictEqual(messages(adapter), ['Device nodeID_007 joined', 'Interview failed: nodeID_007']);
        });
    });

    describe('close, unload', () => {
        it('close while open: switch false, timeout 0, reason; answers of the old connection are ignored', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onInclusionWrite(true);
            const beginAnswer = answer(ws, { success: true, result: { success: true } });
            await controller.onResult(beginAnswer);
            await controller.onInclusionWrite(false);
            const stopAnswer = answer(ws, { success: false, errorCode: 'unknown_error' });
            await controller.close('connection to Z-Wave JS lost');
            assert.deepStrictEqual(adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(adapter.states['info.inclusion_timeout'], { val: 0, ack: true });
            assert.strictEqual(controller.countdownTimer, null);
            assert.strictEqual(await controller.onResult(stopAnswer), false);
            assert.deepStrictEqual(messages(adapter), [
                'Inclusion open for 240 seconds',
                'Inclusion state unknown: connection to Z-Wave JS lost',
            ]);
            // ohne neuen Startzustand wird nichts gesendet
            await controller.onInclusionWrite(true);
            assert.strictEqual(ws.sent.length, 2);
        });

        it('close while closed: no message; a stale open switch from the last run is reset', async () => {
            const a = await setup();
            await a.controller.close('adapter restarted');
            assert.deepStrictEqual(messages(a.adapter), []);

            const b = await setup({ connected: false });
            b.adapter.states['info.inclusion'] = { val: true, ack: true };
            await b.controller.close('adapter restarted');
            assert.deepStrictEqual(b.adapter.states['info.inclusion'], { val: false, ack: true });
            assert.deepStrictEqual(messages(b.adapter), ['Inclusion state unknown: adapter restarted']);
        });

        it('a PIN left in info.inclusion_pin (e.g. after a crash) is cleared at the start', async () => {
            const { adapter, controller } = await setup({ connected: false });
            adapter.states['info.inclusion_pin'] = { val: '12345', ack: false };
            await controller.close('adapter restarted');
            assert.deepStrictEqual(adapter.states['info.inclusion_pin'], { val: '', ack: true });
            adapter.writes.length = 0;
            await controller.close('adapter restarted');
            assert.ok(!adapter.writes.some(w => w.id === 'info.inclusion_pin'), 'an empty PIN is not written again');
        });

        it('stopOnUnload stops only an inclusion the adapter opened', async () => {
            const a = await setup();
            await a.controller.onEvent({ source: 'controller', event: 'inclusion started', strategy: 0 });
            a.controller.stopOnUnload();
            assert.strictEqual(a.ws.sent.length, 0);
            a.controller.allTimerClear();

            const b = await setup();
            await b.controller.onInclusionWrite(true);
            await b.controller.onResult(answer(b.ws, { success: true, result: { success: true } }));
            b.controller.stopOnUnload();
            assert.strictEqual(b.ws.sent.length, 2);
            assert.strictEqual(b.ws.sent[1].command, 'controller.stop_inclusion');
        });

        it('after allTimerClear no new countdown starts', async () => {
            const { ws, controller } = await setup();
            await controller.onInclusionWrite(true);
            controller.allTimerClear();
            await controller.onResult(answer(ws, { success: true, result: { success: true } }));
            assert.strictEqual(controller.countdownTimer, null);
        });
    });

    describe('info.inclusion_security', () => {
        /** @param {FakeAdapter} adapter Der Adapter */
        const choice = adapter => adapter.states['info.inclusion_security'];

        it('each choice sends its Z-Wave JS strategy; the choice goes back to default when the inclusion closes', async () => {
            for (const [security, strategy] of [['default', 0], ['s2', 4], ['s0', 3], ['insecure', 2]]) {
                const { adapter, ws, controller } = await setup();
                adapter.states['info.inclusion_security'] = { val: security, ack: false };
                await controller.onSecurityWrite(security);
                assert.deepStrictEqual(choice(adapter), { val: security, ack: true });
                await controller.onInclusionWrite(true);
                assert.deepStrictEqual(ws.sent[0].options, { strategy });
                await controller.onEvent({ source: 'controller', event: 'inclusion state changed', state: 1 });
                assert.deepStrictEqual(choice(adapter), { val: security, ack: true }, 'kept while open');
                assert.strictEqual(state(adapter).security, security);
                await controller.onEvent({ source: 'controller', event: 'inclusion stopped' });
                assert.deepStrictEqual(choice(adapter), { val: 'default', ack: true });
                controller.stopCountdown();
            }
        });

        it('an unknown value is not taken over: back to default, and the start uses default', async () => {
            for (const val of ['S2', '', null, 4, 'toString']) {
                const { adapter, ws, controller } = await setup();
                adapter.states['info.inclusion_security'] = { val, ack: false };
                await controller.onInclusionWrite(true);
                assert.deepStrictEqual(ws.sent[0].options, { strategy: 0 }, `start with ${val}`);
                controller.pending.clear();
                await controller.onSecurityWrite(val);
                assert.deepStrictEqual(choice(adapter), { val: 'default', ack: true });
                assert.deepStrictEqual(messages(adapter), ['Security rejected: default, s2, s0, insecure required']);
            }
        });

        it('a change while an inclusion starts or is open is written back to the running choice', async () => {
            const rig = await setup();
            const { adapter, ws, controller } = rig;
            adapter.states['info.inclusion_security'] = { val: 's2', ack: true };
            await controller.onInclusionWrite(true);
            await controller.onSecurityWrite('insecure');
            assert.deepStrictEqual(choice(adapter), { val: 's2', ack: true }, 'while starting');
            await controller.onResult(answer(ws, { success: true, result: { success: true } }));
            await controller.onSecurityWrite('insecure');
            assert.deepStrictEqual(choice(adapter), { val: 's2', ack: true }, 'while open');
            assert.deepStrictEqual(messages(adapter).slice(-1), ['Security not changed: inclusion is already open']);
        });

        it('an unknown value is not taken over: the choice made before is written back and used', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onSecurityWrite('s2');
            adapter.states['info.inclusion_security'] = { val: 'xyz', ack: false };
            await controller.onSecurityWrite('xyz');
            assert.deepStrictEqual(choice(adapter), { val: 's2', ack: true });
            await controller.onInclusionWrite(true);
            assert.deepStrictEqual(ws.sent[0].options, { strategy: 4 });
        });

        it('a refused start and a lost connection reset it; closing events without an open inclusion do not', async () => {
            const { adapter, ws, controller } = await setup();
            adapter.states['info.inclusion_security'] = { val: 's0', ack: true };
            await controller.onEvent({ source: 'controller', event: 'inclusion state changed', state: 2 });
            await controller.onEvent({ source: 'controller', event: 'inclusion state changed', state: 0 });
            assert.deepStrictEqual(choice(adapter), { val: 's0', ack: true });
            await controller.onInclusionWrite(true);
            await controller.onResult(answer(ws, { success: true, result: { success: false } }));
            assert.deepStrictEqual(choice(adapter), { val: 'default', ack: true });
            adapter.states['info.inclusion_security'] = { val: 's0', ack: true };
            await controller.close('connection to Z-Wave JS lost');
            assert.deepStrictEqual(choice(adapter), { val: 'default', ack: true });
        });
    });

    describe('info.inclusion_state', () => {
        const IDLE = { v: 1, step: 'idle', security: 'default', endsAt: 0, dsk: '', end: 'none', endReason: '', devices: [] };

        /**
         * Die Events, mit denen Z-Wave JS ein Gerät findet (Controller.ts: "inclusion stopped", Busy, "node found").
         *
         * @param {InclusionController} controller Der Controller
         * @param {number}   nodeId Knotennummer
         * @param {number[]} [ccs]  Unterstützte CommandClasses (0x9f = S2)
         */
        async function find(controller, nodeId, ccs = [0x25, 0x9f]) {
            await controller.onEvent({ source: 'controller', event: 'inclusion stopped' });
            await controller.onEvent({ source: 'controller', event: 'inclusion state changed', state: 3 });
            await controller.onEvent({
                source: 'controller',
                event: 'node found',
                node: { nodeId, deviceClass: null, supportedCCs: ccs, controlledCCs: [] },
            });
        }

        /**
         * Das gefundene Gerät ist aufgenommen: Idle, dann "node added".
         *
         * @param {InclusionController} controller Der Controller
         * @param {number} nodeId Knotennummer
         * @param {number} highestSecurityClass SecurityClass
         * @param {number} [lowSecurityReason] SecurityBootstrapFailure
         */
        async function add(controller, nodeId, highestSecurityClass, lowSecurityReason) {
            await controller.onEvent({ source: 'controller', event: 'inclusion state changed', state: 0 });
            await controller.onEvent({
                source: 'controller',
                event: 'node added',
                node: { nodeId, highestSecurityClass, ready: false },
                result:
                    lowSecurityReason === undefined ? { lowSecurity: false } : { lowSecurity: true, lowSecurityReason },
            });
        }

        it('a secure device with PIN: open, securing, pin, securing, secured, reading, ready', async () => {
            const rig = await setup();
            const { adapter, controller, clock } = rig;
            await openOwn(rig);
            const endsAt = clock.t + INCLUSION_TIME * 1000;
            assert.deepStrictEqual(state(adapter), { ...IDLE, step: 'open', endsAt });

            clock.t += 5000;
            await find(controller, 12);
            const device = {
                node: 12,
                id: 'nodeID_012',
                step: 'found',
                chosen: 'default',
                security: '',
                securityError: '',
                error: '',
                foundAt: clock.t,
                joinedAt: 0,
                doneAt: 0,
            };
            assert.deepStrictEqual(state(adapter), { ...IDLE, step: 'securing', devices: [device] });

            await controller.onEvent({ event: 'grant security classes', requested: { securityClasses: [1] } });
            await controller.onEvent({ event: 'validate dsk and enter pin', dsk: '-23456-34567' });
            assert.deepStrictEqual(state(adapter), {
                ...IDLE,
                step: 'pin',
                dsk: '-23456-34567',
                devices: [device],
            });
            await controller.onPinWrite('123');
            assert.strictEqual(state(adapter).step, 'pin', 'a rejected PIN: still waiting');
            await controller.onPinWrite('12345');
            assert.deepStrictEqual(state(adapter), { ...IDLE, step: 'securing', devices: [device] });
            assert.ok(!JSON.stringify(adapter.writes).includes('12345'), 'the PIN is in no state');

            clock.t += 2000;
            await add(controller, 12, 1);
            Object.assign(device, { step: 'secured', security: 's2_auth', joinedAt: clock.t });
            assert.deepStrictEqual(state(adapter), { ...IDLE, devices: [device] });

            await controller.onEvent({ source: 'node', event: 'interview started', nodeId: 12 });
            device.step = 'reading';
            assert.deepStrictEqual(state(adapter), { ...IDLE, devices: [device] });

            clock.t += 48000;
            await controller.status.onNodeReady({ nodeId: 12, highestSecurityClass: 1 });
            await controller.onEvent({ source: 'node', event: 'interview completed', nodeId: 12 });
            Object.assign(device, { step: 'ready', doneAt: clock.t });
            assert.deepStrictEqual(state(adapter), { ...IDLE, devices: [device] });
        });

        it('wrong PIN: Z-Wave JS does not interview the device, so it is failed at once; an older version that does brings it back', async () => {
            const rig = await setup();
            const { adapter, controller, clock } = rig;
            await openOwn(rig);
            await find(controller, 13);
            await add(controller, 13, -1, 6);
            const [device] = state(adapter).devices;
            assert.strictEqual(device.step, 'failed');
            assert.strictEqual(device.error, 'not_secured');
            assert.strictEqual(device.securityError, 'wrong_pin');
            assert.strictEqual(device.security, 'none');
            assert.strictEqual(device.doneAt, clock.t);

            await controller.onEvent({ source: 'node', event: 'interview started', nodeId: 13 });
            assert.deepStrictEqual(
                [state(adapter).devices[0].step, state(adapter).devices[0].error, state(adapter).devices[0].doneAt],
                ['reading', '', 0],
            );
            await controller.status.onNodeReady({ nodeId: 13, highestSecurityClass: -1 });
            assert.deepStrictEqual(
                [state(adapter).devices[0].step, state(adapter).devices[0].securityError],
                ['ready', 'wrong_pin'],
            );
        });

        it('every SecurityBootstrapFailure has its value; only a failed S2 exchange ends the device', async () => {
            const names = [
                'cancelled',
                'no_keys',
                'no_callbacks',
                'timeout',
                'wrong_parameters',
                'device_cancelled',
                'wrong_pin',
                'wrong_level',
                's0_downgrade',
                'unknown',
            ];
            for (const [reason, name] of names.entries()) {
                const rig = await setup();
                await openOwn(rig);
                await find(rig.controller, 14);
                await add(rig.controller, 14, reason === 8 ? 7 : -1, reason);
                const [s2] = state(rig.adapter).devices;
                assert.strictEqual(s2.securityError, name);
                assert.strictEqual(s2.step, name === 's0_downgrade' ? 'secured' : 'failed', name);
            }
            // diese Gründe gibt es auch beim S0-Schlüsselaustausch: danach liest Z-Wave JS das Gerät trotzdem aus
            for (const reason of [1, 3, 9]) {
                for (const [security, ccs] of [['default', [0x62, 0x98]], ['s0', [0x62, 0x98, 0x9f]]]) {
                    const rig = await setup();
                    rig.adapter.states['info.inclusion_security'] = { val: security, ack: true };
                    await openOwn(rig);
                    await find(rig.controller, 15, /** @type {number[]} */ (ccs));
                    await add(rig.controller, 15, -1, reason);
                    assert.strictEqual(state(rig.adapter).devices[0].step, 'secured', `${security}: ${names[reason]}`);
                }
            }
            const rig = await setup();
            await openOwn(rig);
            await find(rig.controller, 14);
            await add(rig.controller, 14, -1, 99);
            assert.strictEqual(state(rig.adapter).devices[0].securityError, 'unknown');
        });

        it('chosen on purpose is no fault: unencrypted and S0 on a device with S2', async () => {
            for (const [security, securityClass, level] of [['insecure', -1, 'none'], ['s0', 7, 's0']]) {
                const rig = await setup();
                rig.adapter.states['info.inclusion_security'] = { val: security, ack: true };
                await openOwn(rig);
                await find(rig.controller, 14);
                await add(rig.controller, 14, Number(securityClass));
                const [device] = state(rig.adapter).devices;
                assert.deepStrictEqual(
                    [device.step, device.chosen, device.security, device.securityError],
                    ['secured', security, level, ''],
                );
            }
        });

        it('a second device while the first is still read: both stay, newest first; the inclusion is free in between', async () => {
            const rig = await setup();
            const { adapter, controller } = rig;
            await openOwn(rig);
            await find(controller, 12);
            await add(controller, 12, 0);
            await controller.onEvent({ source: 'node', event: 'interview started', nodeId: 12 });
            assert.strictEqual(state(adapter).step, 'idle');
            await openOwn(rig);
            await find(controller, 13);
            assert.deepStrictEqual(
                state(adapter).devices.map((/** @type {any} */ d) => [d.node, d.step]),
                [[13, 'found'], [12, 'reading']],
            );
        });

        it('interview failures: a retried one keeps reading; final ones say why; a later ready still counts', async () => {
            const rig = await setup();
            const { adapter, controller } = rig;
            await openOwn(rig);
            await find(controller, 14);
            await add(controller, 14, -1);
            await controller.onEvent({ event: 'interview started', nodeId: 14 });
            const args = { errorMessage: 'x', attempt: 1, maxAttempts: 5 };
            await controller.onEvent({ event: 'interview failed', nodeId: 14, args: { ...args, isFinal: false } });
            assert.strictEqual(state(adapter).devices[0].step, 'reading');
            await controller.onEvent({ event: 'interview failed', nodeId: 14, args: { ...args, isFinal: true } });
            assert.deepStrictEqual([state(adapter).devices[0].step, state(adapter).devices[0].error], ['failed', 'attempts']);
            await controller.onEvent({ event: 'interview failed', nodeId: 14, args: { errorMessage: 'x', isFinal: true } });
            assert.strictEqual(state(adapter).devices[0].error, 'not_reachable');
            await controller.status.onNodeReady({ nodeId: 14 });
            assert.deepStrictEqual([state(adapter).devices[0].step, state(adapter).devices[0].error], ['ready', '']);
            // ein späteres erneutes Interview ändert ein fertiges Gerät nicht
            await controller.onEvent({ event: 'interview started', nodeId: 14 });
            assert.strictEqual(state(adapter).devices[0].step, 'ready');
        });

        it('end: timeout, stopped by a write, stopped elsewhere, failed, aborted', async () => {
            /** @param {(rig: any) => Promise<void>} run Was nach dem Öffnen geschieht */
            const endOf = async run => {
                const rig = await setup();
                await openOwn(rig);
                await run(rig);
                const { step, end, endsAt, dsk } = state(rig.adapter);
                return { step, end, endsAt, dsk };
            };
            /** @param {InclusionController} controller Der Controller */
            const closed = async controller => {
                await controller.onEvent({ event: 'inclusion stopped' });
                await controller.onEvent({ event: 'inclusion state changed', state: 0 });
            };
            const idle = { step: 'idle', endsAt: 0, dsk: '' };
            assert.deepStrictEqual(
                await endOf(async ({ controller, clock }) => {
                    clock.t += INCLUSION_TIME * 1000;
                    await controller.countdownTick();
                    await closed(controller);
                }),
                { ...idle, end: 'timeout' },
            );
            assert.deepStrictEqual(
                await endOf(async ({ controller }) => {
                    await controller.onInclusionWrite(false);
                    await closed(controller);
                }),
                { ...idle, end: 'stopped' },
            );
            assert.deepStrictEqual(
                await endOf(async ({ controller, ws }) => {
                    await controller.onInclusionWrite(false);
                    await controller.onResult(answer(ws, { success: true, result: { success: false } }));
                }),
                { ...idle, end: 'stopped' },
                'only the result, no events',
            );
            assert.deepStrictEqual(await endOf(({ controller }) => closed(controller)), { ...idle, end: 'stopped' });
            assert.deepStrictEqual(
                await endOf(async ({ controller }) => {
                    await controller.onEvent({ event: 'inclusion failed' });
                    await closed(controller);
                }),
                { ...idle, end: 'failed' },
            );
            assert.deepStrictEqual(
                await endOf(async ({ controller }) => {
                    await find(controller, 12);
                    await controller.onEvent({ event: 'validate dsk and enter pin', dsk: '-1' });
                    await controller.onEvent({ event: 'inclusion aborted' });
                }),
                { step: 'securing', endsAt: 0, dsk: '', end: 'aborted' },
            );
            assert.deepStrictEqual(
                await endOf(async ({ controller }) => {
                    await find(controller, 12);
                    await controller.onEvent({ event: 'validate dsk and enter pin', dsk: '-1' });
                    await controller.onEvent({ event: 'inclusion aborted' });
                    await add(controller, 12, -1, 0);
                }),
                { ...idle, end: 'aborted' },
            );
        });

        it('a stop answered while a found device is being secured does not end the securing', async () => {
            const rig = await setup();
            const { adapter, ws, controller } = rig;
            await openOwn(rig);
            await controller.onInclusionWrite(false);
            await find(controller, 12);
            await controller.onResult(answer(ws, { success: true, result: { success: false } }));
            assert.deepStrictEqual([state(adapter).step, state(adapter).end], ['securing', 'none']);
        });

        it('refused starts say why', async () => {
            /** @param {(rig: any) => Promise<void>} run Der Start */
            const refused = async run => {
                const rig = await setup();
                await run(rig);
                const { step, end, endReason } = state(rig.adapter);
                assert.deepStrictEqual([step, end], ['idle', 'refused']);
                return endReason;
            };
            /** @param {object} fields Antwort von Z-Wave JS */
            const answered = fields =>
                refused(async ({ controller, ws }) => {
                    await controller.onInclusionWrite(true);
                    await controller.onResult(answer(ws, fields));
                });
            assert.strictEqual(await answered({ success: true, result: { success: false } }), 'busy');
            assert.strictEqual(await answered({ success: false, errorCode: 'inclusion_already_in_progress' }), 'busy');
            assert.strictEqual(await answered({ success: false, errorCode: 'zwave_error' }), 'error');
            assert.strictEqual(
                await refused(async ({ controller, adapter }) => {
                    adapter.states['info.sendMessageAllowed'] = { val: false, ack: true };
                    await controller.onInclusionWrite(true);
                }),
                'sending_off',
            );
            assert.strictEqual(
                await refused(async ({ controller, ws }) => {
                    ws.open = false;
                    await controller.onInclusionWrite(true);
                }),
                'not_connected',
            );
        });

        it('opened by another client: its strategy, no end time, and its PIN question is not shown', async () => {
            const { adapter, controller } = await setup();
            await controller.onEvent({ event: 'inclusion state changed', state: 1 });
            await controller.onEvent({ event: 'inclusion started', strategy: 3 });
            assert.deepStrictEqual(state(adapter), { ...IDLE, step: 'open', security: 's0' });
            await controller.onEvent({ event: 'validate dsk and enter pin', dsk: '-1' });
            assert.strictEqual(state(adapter).step, 'open');
            await controller.onEvent({ event: 'inclusion started' });
            assert.strictEqual(state(adapter).security, 's0', 'without a strategy: unchanged');
            await controller.onEvent({ event: 'inclusion started', strategy: 1 });
            assert.strictEqual(state(adapter).security, 'default', 'SmartStart');
        });

        it('busy with something else (state Busy without a found device) is no pairing step', async () => {
            const { adapter, controller } = await setup();
            await controller.status.update({});
            await controller.onEvent({ event: 'inclusion state changed', state: 3 });
            assert.deepStrictEqual(state(adapter), IDLE, 'while busy');
            await controller.onEvent({ event: 'inclusion state changed', state: 0 });
            assert.deepStrictEqual(state(adapter), IDLE);
        });

        it('lost connection: end disconnected, a device being secured has failed, a device being read goes on', async () => {
            const rig = await setup();
            const { adapter, controller, clock } = rig;
            await openOwn(rig);
            await find(controller, 12);
            await add(controller, 12, 2);
            await controller.onEvent({ event: 'interview started', nodeId: 12 });
            await openOwn(rig);
            await find(controller, 13);
            await controller.close('connection to Z-Wave JS lost');
            const after = state(adapter);
            assert.deepStrictEqual([after.step, after.end], ['idle', 'disconnected']);
            assert.deepStrictEqual(
                after.devices.map((/** @type {any} */ d) => [d.node, d.step, d.error, d.doneAt]),
                [[13, 'failed', 'disconnected', clock.t], [12, 'reading', '', 0]],
            );
            await controller.onStartState({ controller: { inclusionState: 0 } });
            await controller.status.onNodeReady({ nodeId: 12, highestSecurityClass: 2 });
            assert.deepStrictEqual([state(adapter).devices[1].step, state(adapter).end], ['ready', 'disconnected']);
        });

        it('lost connection while a start waits for its answer: disconnected; while idle: nothing', async () => {
            const { adapter, controller } = await setup();
            await controller.close('connection to Z-Wave JS lost');
            assert.strictEqual(state(adapter).end, 'none');
            await controller.onStartState({ controller: { inclusionState: 0 } });
            await controller.onInclusionWrite(true);
            await controller.close('connection to Z-Wave JS lost');
            assert.deepStrictEqual([state(adapter).step, state(adapter).end], ['idle', 'disconnected']);
        });

        it('still open after a reconnect: the adapter closes it, end stays disconnected', async () => {
            const rig = await setup();
            const { adapter, ws, controller } = rig;
            await openOwn(rig);
            await controller.close('connection to Z-Wave JS lost');
            await controller.onStartState({ controller: { inclusionState: 1 } });
            controller.stopCountdown();
            assert.strictEqual(stops(ws).length, 1);
            await controller.onEvent({ event: 'inclusion stopped' });
            await controller.onEvent({ event: 'inclusion state changed', state: 0 });
            assert.deepStrictEqual([state(adapter).step, state(adapter).end], ['idle', 'disconnected']);
        });

        it('restart of the adapter: the last state is read back; an unreadable one is replaced', async () => {
            const rig = await setup();
            await openOwn(rig);
            await find(rig.controller, 12);
            await add(rig.controller, 12, 0);
            await openOwn(rig);
            const next = new InclusionController(rig.adapter, () => rig.clock.t);
            await next.status.restore();
            await next.close('adapter restarted');
            assert.deepStrictEqual([state(rig.adapter).step, state(rig.adapter).end], ['idle', 'disconnected']);
            assert.deepStrictEqual(
                state(rig.adapter).devices.map((/** @type {any} */ d) => d.node),
                [12],
            );
            for (const val of ['', 'x{', 'null', '{"v":2,"devices":[]}', '{"v":1}', null]) {
                const adapter = new FakeAdapter();
                adapter.states['info.inclusion_state'] = { val, ack: true };
                const controller = new InclusionController(adapter);
                await controller.status.restore();
                await controller.close('adapter restarted');
                assert.deepStrictEqual(state(adapter), IDLE, `last state ${val}`);
            }
        });

        it('key exchange that ends after a reconnect or a restart: a failed one is failed, not "secured"', async () => {
            for (const [reason, name] of [[0, 'cancelled'], [3, 'timeout'], [9, 'unknown']]) {
                for (const restart of [false, true]) {
                    const rig = await setup();
                    await openOwn(rig);
                    await find(rig.controller, 13);
                    await rig.controller.onEvent({ event: 'validate dsk and enter pin', dsk: '-1' });
                    let controller = rig.controller;
                    if (restart) {
                        controller = new InclusionController(rig.adapter, () => rig.clock.t);
                        await controller.status.restore();
                    }
                    await controller.close('connection to Z-Wave JS lost');
                    await controller.onStartState({ controller: { inclusionState: 3 }, nodes: [{ nodeId: 1 }, { nodeId: 13 }] });
                    assert.strictEqual(state(rig.adapter).step, 'securing', 'Z-Wave JS is still busy: no new start yet');
                    await add(controller, 13, -1, Number(reason));
                    const after = state(rig.adapter);
                    assert.deepStrictEqual(
                        [after.step, after.devices[0].step, after.devices[0].error, after.devices[0].securityError],
                        ['idle', 'failed', 'not_secured', name],
                        `restart ${restart}`,
                    );
                }
            }
        });

        it('a node replaced by another client ("node found" has only its number): a wrong PIN is failed', async () => {
            const { adapter, controller } = await setup();
            await controller.onEvent({ event: 'inclusion state changed', state: 1 });
            await controller.onEvent({ event: 'inclusion started', strategy: 4 });
            await controller.onEvent({ event: 'inclusion stopped' });
            await controller.onEvent({ event: 'node removed', node: { nodeId: 7 }, reason: 2 });
            await controller.onEvent({ event: 'inclusion state changed', state: 3 });
            await controller.onEvent({ event: 'node found', node: { nodeId: 7 } });
            await add(controller, 7, -1, 6);
            const [device] = state(adapter).devices;
            assert.deepStrictEqual([device.step, device.error, device.chosen], ['failed', 'not_secured', 's2']);
        });

        it('open by another client at connect: the last own choice does not count for it', async () => {
            const rig = await setup();
            const { adapter, controller } = rig;
            adapter.states['info.inclusion_security'] = { val: 'insecure', ack: true };
            await openOwn(rig);
            await controller.onEvent({ event: 'inclusion state changed', state: 0 });
            assert.strictEqual(state(adapter).security, 'insecure');
            await controller.close('connection to Z-Wave JS lost');
            await controller.onStartState({ controller: { inclusionState: 1 } });
            assert.deepStrictEqual([state(adapter).step, state(adapter).security], ['open', 'default']);
        });

        it('found without an open inclusion, or only seen at "node added": the choice of an earlier inclusion does not count', async () => {
            for (const security of ['s0', 'insecure']) {
                for (const missed of [false, true]) {
                    const rig = await setup();
                    const { adapter, controller } = rig;
                    adapter.states['info.inclusion_security'] = { val: security, ack: true };
                    await openOwn(rig);
                    await controller.onEvent({ event: 'inclusion stopped' });
                    await controller.onEvent({ event: 'inclusion state changed', state: 0 });
                    if (missed) {
                        await controller.close('connection to Z-Wave JS lost');
                        await controller.onStartState({ controller: { inclusionState: 3 }, nodes: [{ nodeId: 1 }, { nodeId: 20 }] });
                    } else {
                        // von einem anderen Z-Wave-Controller angelernt: Busy und "node found" ohne "inclusion started"
                        await controller.onEvent({ event: 'inclusion state changed', state: 3 });
                        await controller.onEvent({ event: 'node found', node: { nodeId: 20 } });
                    }
                    await add(controller, 20, -1, 3);
                    const after = state(adapter);
                    const [device] = after.devices;
                    assert.deepStrictEqual(
                        [after.security, device.chosen, device.step, device.error, device.securityError],
                        ['default', 'default', 'failed', 'not_secured', 'timeout'],
                        `${security}, missed ${missed}`,
                    );
                }
            }
        });

        it('a start whose answer got lost opens all the same: its choice counts, not the one before', async () => {
            const rig = await setup();
            const { adapter, controller } = rig;
            adapter.states['info.inclusion_security'] = { val: 'insecure', ack: true };
            await openOwn(rig);
            await controller.onEvent({ event: 'inclusion state changed', state: 0 });
            adapter.states['info.inclusion_security'] = { val: 's2', ack: true };
            await controller.onInclusionWrite(true);
            await controller.close('connection to Z-Wave JS lost');
            await controller.onStartState({ controller: { inclusionState: 1 } });
            controller.stopCountdown();
            assert.deepStrictEqual([state(adapter).step, state(adapter).security], ['open', 's2']);
            await find(controller, 21);
            assert.strictEqual(state(adapter).devices[0].chosen, 's2');
        });

        it('a new start clears the refusal of the previous one, so a second refusal is written again', async () => {
            const { adapter, ws, controller } = await setup();
            const ends = () =>
                adapter.writes
                    .filter(w => w.id === 'info.inclusion_state')
                    .map(w => JSON.parse(String(w.val)))
                    .map(s => `${s.end} ${s.endReason}`.trim());
            for (let i = 0; i < 2; i++) {
                await controller.onInclusionWrite(true);
                await controller.onResult(answer(ws, { success: true, result: { success: false } }));
            }
            adapter.states['info.sendMessageAllowed'] = { val: false, ack: true };
            await controller.onInclusionWrite(true);
            await controller.onInclusionWrite(true);
            // das erste "none" steht schon da
            assert.deepStrictEqual(ends(), [
                'refused busy',
                'none',
                'refused busy',
                'none',
                'refused sending_off',
                'none',
                'refused sending_off',
            ]);
        });

        it('refused because another client was faster: its inclusion ends without the refusal', async () => {
            for (const device of [false, true]) {
                const { adapter, ws, controller } = await setup();
                await controller.onInclusionWrite(true);
                await controller.onEvent({ event: 'inclusion state changed', state: 1 });
                await controller.onEvent({ event: 'inclusion started', strategy: 0 });
                await controller.onResult(answer(ws, { success: true, result: { success: false } }));
                assert.deepStrictEqual(
                    [state(adapter).step, state(adapter).endsAt, state(adapter).end, state(adapter).endReason],
                    ['open', 0, 'refused', 'busy'],
                );
                if (device) {
                    await find(controller, 9);
                    await add(controller, 9, 1);
                } else {
                    await controller.onEvent({ event: 'inclusion stopped' });
                    await controller.onEvent({ event: 'inclusion state changed', state: 0 });
                }
                assert.deepStrictEqual(
                    [state(adapter).step, state(adapter).end, state(adapter).endReason],
                    ['idle', device ? 'none' : 'stopped', ''],
                );
            }
        });

        it('a start while a device is being secured is refused and leaves the running choice alone', async () => {
            const rig = await setup();
            const { adapter, ws, controller } = rig;
            await openOwn(rig);
            await find(controller, 12);
            adapter.states['info.inclusion_security'] = { val: 'insecure', ack: true };
            await controller.onInclusionWrite(true);
            await controller.onResult(answer(ws, { success: false, errorCode: 'inclusion_already_in_progress' }));
            const { step, security, end, endReason } = state(adapter);
            assert.deepStrictEqual([step, security, end, endReason], ['securing', 'default', 'refused', 'busy']);
        });

        it('a refused stop does not count: the inclusion ends by timeout', async () => {
            const rig = await setup();
            const { adapter, ws, controller, clock } = rig;
            await openOwn(rig);
            await controller.onInclusionWrite(false);
            await controller.onResult(answer(ws, { success: false, errorCode: 'zwave_error' }));
            clock.t += INCLUSION_TIME * 1000;
            await controller.countdownTick();
            await controller.onEvent({ event: 'inclusion state changed', state: 0 });
            assert.strictEqual(state(adapter).end, 'timeout');
        });

        it('start state: devices removed meanwhile disappear, dead ones have failed, an empty node list says nothing', async () => {
            const rig = await setup();
            const { adapter, controller } = rig;
            for (const node of [12, 13, 14]) {
                await openOwn(rig);
                await find(controller, node);
                await add(controller, node, 1);
                await controller.onEvent({ event: 'interview started', nodeId: node });
            }
            const steps = () => state(adapter).devices.map((/** @type {any} */ d) => `${d.node} ${d.step} ${d.error}`.trim());
            await controller.onStartState({ controller: { inclusionState: 0 }, nodes: [] });
            assert.deepStrictEqual(steps(), ['14 reading', '13 reading', '12 reading']);
            const nodes = [
                { nodeId: 1, ready: true, status: 4 },
                { nodeId: 12, ready: false, status: 3 },
                { nodeId: 14, ready: false, status: 1 },
            ];
            await controller.onStartState({ controller: { inclusionState: 3 }, nodes });
            assert.deepStrictEqual(steps(), ['14 reading', '12 failed not_reachable']);
            assert.strictEqual(state(adapter).step, 'idle', 'busy with something else');
        });

        it('close cleans up even when a state cannot be written', async () => {
            const { adapter, ws, controller } = await setup();
            await controller.onInclusionWrite(true);
            const write = adapter.setStateChangedAsync;
            adapter.setStateChangedAsync = async () => {
                throw new Error('DB closed');
            };
            await assert.rejects(controller.close('connection to Z-Wave JS lost'), /DB closed/);
            adapter.setStateChangedAsync = write;
            await controller.onStartState({ controller: { inclusionState: 0 } });
            await controller.onInclusionWrite(true);
            assert.strictEqual(ws.sent.length, 2, 'the next start is sent');
        });

        it('a removed device disappears; at most 10 devices stay', async () => {
            const rig = await setup();
            const { adapter, controller } = rig;
            for (let node = 1; node <= 12; node++) {
                await openOwn(rig);
                await find(controller, node);
                await add(controller, node, 0);
            }
            const nodes = () => state(adapter).devices.map((/** @type {any} */ d) => d.node);
            assert.deepStrictEqual(nodes(), [12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
            await controller.onEvent({ event: 'node removed', node: { nodeId: 11 }, reason: 0 });
            assert.deepStrictEqual(nodes(), [12, 10, 9, 8, 7, 6, 5, 4, 3]);
        });
    });
});
