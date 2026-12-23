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
});
