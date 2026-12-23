'use strict';

/**
 * RemovalController mit simuliertem Z-Wave JS und gestellter Uhr.
 *
 * Nicht bewiesen (nur mit einem echten Stick zu prüfen): dass Z-Wave JS die Events und Ergebnisse in dieser
 * Reihenfolge schickt (sie stammt aus dem Quelltext von zwave-js 15.34.1), und wie der Stick im Weg "gone"
 * über ein schlafendes Batteriegerät entscheidet.
 */

const assert = require('assert');
const { describe, it, beforeEach, afterEach } = require('mocha');
const { mock } = require('node:test');
const {
    RemovalController,
    RemovalRequest,
    REMOVAL_TIME,
    STOP_RETRY_TIME,
    ANSWER_TIME,
} = require('../../lib/removalController');

const START = 1_800_000_000_000;
const IDLE = 0;
const INCLUDING = 1;
const EXCLUDING = 2;
const BUSY = 3;
const SMART_START = 4;

class FakeAdapter {
    constructor() {
        /** @type {Record<string, any>} */
        this.states = { 'info.sendMessageAllowed': { val: true, ack: true } };
        /** @type {Record<string, any>} */
        this.objects = {
            nodeID_007: { common: { name: 'Lamp kitchen' } },
            nodeID_013: { common: { name: 'Switch hall' } },
        };
        /** @type {string[]} */
        this.deleted = [];
        /** @type {string[]} */
        this.logs = [];
        /** @type {any[]} */
        this.sent = [];
        this.wsOpen = true;
        this.inclusionController = { active: false };
        const log = (/** @type {string} */ level) => (/** @type {string} */ m) => this.logs.push(`${level}: ${m}`);
        this.log = { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
        this.websocketController = {
            isConnected: () => this.wsOpen,
            send: (/** @type {string} */ m) => this.sent.push(JSON.parse(m)),
        };
    }
    /** @param {string} id State-ID */
    async getStateAsync(id) {
        return this.states[id] || null;
    }
    /**
     * @param {string}  id  State-ID
     * @param {any}     val Wert
     * @param {boolean} ack Bestätigt
     */
    async setStateChangedAsync(id, val, ack) {
        this.states[id] = { val, ack };
    }
    /** @param {string} id Objekt-ID */
    async getObjectAsync(id) {
        return this.objects[id] || null;
    }
    /** @param {string} id Objekt-ID */
    async deleteNode(id) {
        this.deleted.push(id);
        delete this.objects[id];
    }
    /** @param {() => Promise<void>} fn Schritt des RemovalControllers */
    async removalRun(fn) {
        await fn();
    }
}

/** @type {FakeAdapter} */
let adapter;
/** @type {RemovalController} */
let removal;

const state = () => JSON.parse(adapter.states['info.removal_state'].val);
const deadline = () => adapter.states['info.removal_deadline'].val;
const commands = () => adapter.sent.map(m => m.command.replace('controller.', ''));

/** Lässt Promise-Schritte laufen (setImmediate ist nicht gestellt). */
async function flush() {
    for (let i = 0; i < 5; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
}

/** @param {number} seconds Um so viel geht die Uhr vor */
async function pass(seconds) {
    for (let i = 0; i < seconds; i++) {
        mock.timers.tick(1000);
        await flush();
    }
}

/**
 * @param {number}   [inclusionState] Zustand von Z-Wave JS
 * @param {number[]} [nodes]          Knoten, die Z-Wave JS kennt
 */
function startState(inclusionState = IDLE, nodes = [1, 7, 13]) {
    return removal.onStartState({
        controller: { inclusionState, ownNodeId: 1 },
        nodes: nodes.map(nodeId => ({ nodeId })),
    });
}

/**
 * Schickt einen Befehl; answers sammelt die Antworten.
 *
 * @param {(request: RemovalRequest) => Promise<void>} run Aufruf des Controllers
 */
async function command(run) {
    /** @type {any[]} */
    const answers = [];
    // der Zustand, wie ihn der Absender beim Eintreffen der Antwort lesen kann
    /** @type {any[]} */
    const seen = [];
    await run(
        new RemovalRequest(answer => {
            answers.push(answer);
            seen.push(adapter.states['info.removal_state'] && state());
        }),
    );
    return { answers, seen };
}
const start = (/** @type {any} */ message) => command(request => removal.start(message, request));
const stop = () => command(request => removal.stop(request));

/**
 * @param {object} fields    Felder des Ergebnisses
 * @param {string} [ofCommand] Befehl, zu dem es gehört (der letzte dieser Art)
 */
function result(fields, ofCommand) {
    const all = adapter.sent.filter(m => !ofCommand || m.command === `controller.${ofCommand}`);
    return removal.onResult({ type: 'result', messageId: all[all.length - 1].messageId, ...fields });
}
const ok = (/** @type {boolean} */ success = true) => ({ success: true, result: { success } });
const refused = (/** @type {string} */ zwaveErrorCodeName, /** @type {string} */ zwaveErrorMessage) => ({
    success: false,
    errorCode: 'zwave_error',
    zwaveErrorCodeName,
    zwaveErrorMessage,
});

const zwave = (/** @type {number} */ s) => removal.onEvent({ event: 'inclusion state changed', state: s });
const nodeRemoved = (/** @type {number} */ nodeId, reason = 0) =>
    removal.onEvent({ event: 'node removed', node: { nodeId }, reason });

/** Öffnet das Abmelden für Knoten 13 bis "open". */
async function open() {
    const sent = await start({ node: 13, mode: 'button' });
    await zwave(EXCLUDING);
    await result(ok());
    return sent;
}

describe('RemovalController', () => {
    beforeEach(async () => {
        mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
        adapter = new FakeAdapter();
        removal = new RemovalController(adapter);
        await startState();
    });

    afterEach(() => {
        removal.allTimerClear();
        mock.timers.reset();
    });

    describe('mode button', () => {
        it('opens the exclusion and answers after Z-Wave JS confirmed it, with the state written before', async () => {
            const { answers, seen } = await start({ node: 13, mode: 'button' });
            assert.deepStrictEqual(commands(), ['begin_exclusion']);
            await zwave(EXCLUDING);
            assert.deepStrictEqual(answers, []);
            await result(ok());
            assert.deepStrictEqual(answers, [{ ok: true }]);
            const expected = {
                v: 1,
                step: 'open',
                node: 13,
                mode: 'button',
                startedAt: START,
                endsAt: START + REMOVAL_TIME * 1000,
                end: 'none',
                removed: 0,
                removedId: '',
                removedName: '',
            };
            assert.deepStrictEqual(seen, [expected]);
            assert.strictEqual(adapter.states['info.removal_state'].ack, true);
            assert.strictEqual(deadline(), START + REMOVAL_TIME * 1000);
        });

        it('removed: deletes the objects, but only reports it when Z-Wave JS is idle again', async () => {
            await open();
            await removal.onEvent({ event: 'exclusion stopped' });
            assert.strictEqual(state().step, 'open');
            await nodeRemoved(13);
            assert.strictEqual(state().step, 'open');
            assert.strictEqual(removal.isTarget(13), true);
            await zwave(IDLE);
            const now = state();
            assert.deepStrictEqual(
                [now.step, now.endsAt, now.end, now.removed, now.removedId, now.removedName],
                ['idle', 0, 'removed', 13, 'nodeID_013', 'Switch hall'],
            );
            assert.deepStrictEqual(adapter.deleted, ['nodeID_013']);
            assert.strictEqual(deadline(), 0);
            assert.strictEqual(removal.active, false);
            await pass(REMOVAL_TIME + STOP_RETRY_TIME);
            assert.deepStrictEqual(commands(), ['begin_exclusion'], 'nothing left to close');
        });

        it('other: keeps the objects of the other node and gives its name', async () => {
            await open();
            await nodeRemoved(7);
            assert.strictEqual(removal.isTarget(7), false);
            await zwave(IDLE);
            const now = state();
            assert.deepStrictEqual(
                [now.end, now.node, now.removed, now.removedId, now.removedName],
                ['other', 13, 7, 'nodeID_007', 'Lamp kitchen'],
            );
            assert.deepStrictEqual(adapter.deleted, []);
        });

        it('after "other", a removal of that node only deletes its objects', async () => {
            await open();
            await nodeRemoved(7);
            await zwave(IDLE);
            for (const mode of ['button', 'gone']) {
                adapter.sent.length = 0;
                adapter.deleted.length = 0;
                const { answers, seen } = await start({ node: 7, mode });
                assert.deepStrictEqual(answers, [{ ok: true }]);
                assert.deepStrictEqual([seen[0].step, seen[0].end, seen[0].node, seen[0].mode], ['idle', 'removed', 7, mode]);
                assert.deepStrictEqual(adapter.deleted, ['nodeID_007']);
                assert.deepStrictEqual(adapter.sent, []);
            }
        });

        it('nothing: Z-Wave JS closed the exclusion without a node', async () => {
            await open();
            await removal.onEvent({ event: 'exclusion stopped' });
            await zwave(IDLE);
            assert.strictEqual(state().end, 'nothing');
            assert.strictEqual(state().removed, 0);
        });

        it('failed: Z-Wave JS reported "exclusion failed"', async () => {
            await open();
            await removal.onEvent({ event: 'exclusion failed' });
            assert.strictEqual(state().step, 'open');
            await zwave(IDLE);
            assert.strictEqual(state().end, 'failed');
        });

        it('the result may overtake its events: idle before "excluding" (SmartStart paused) does not end it', async () => {
            await zwave(SMART_START);
            const { answers } = await start({ node: 13, mode: 'button' });
            await result(ok());
            assert.deepStrictEqual(answers, [{ ok: true }]);
            await zwave(IDLE);
            await zwave(EXCLUDING);
            assert.strictEqual(state().step, 'open');
            await nodeRemoved(13);
            await zwave(IDLE);
            await zwave(SMART_START);
            assert.strictEqual(state().end, 'removed');
        });

        it('Z-Wave JS busy or an error: answered, state unchanged', async () => {
            const before = adapter.states['info.removal_state'];
            const busy = await start({ node: 13, mode: 'button' });
            await result(ok(false));
            assert.deepStrictEqual(busy.answers, [{ ok: false, error: 'busy' }]);
            const failed = await start({ node: 13, mode: 'button' });
            await result(refused('Controller_ExclusionFailed', 'The exclusion could not be started.'));
            assert.deepStrictEqual(failed.answers, [{ ok: false, error: 'error' }]);
            assert.strictEqual(adapter.states['info.removal_state'], before);
            assert.strictEqual(deadline(), 0);
            assert.strictEqual(removal.active, false);
        });

        it('no confirmation in time: answers error, closes the late exclusion at once, state unchanged', async () => {
            const before = adapter.states['info.removal_state'];
            const { answers } = await start({ node: 13, mode: 'button' });
            await pass(ANSWER_TIME);
            assert.deepStrictEqual(answers, [{ ok: false, error: 'error' }]);
            await zwave(EXCLUDING);
            await result(ok());
            assert.deepStrictEqual(commands(), ['begin_exclusion', 'stop_exclusion']);
            assert.strictEqual(removal.active, true, 'busy until it is closed');
            await result(ok());
            await zwave(IDLE);
            assert.strictEqual(removal.active, false);
            assert.deepStrictEqual(answers, [{ ok: false, error: 'error' }], 'answered once');
            assert.strictEqual(adapter.states['info.removal_state'], before);
            assert.strictEqual(deadline(), 0);
        });

        it('never answered by Z-Wave JS: busy until the limit, then free again; opened even later: closed at once', async () => {
            const { answers } = await start({ node: 13, mode: 'button' });
            await pass(REMOVAL_TIME - 1);
            assert.deepStrictEqual(answers, [{ ok: false, error: 'error' }]);
            assert.strictEqual(removal.active, true);
            await pass(1);
            assert.strictEqual(removal.active, false);
            assert.strictEqual(deadline(), 0);
            assert.deepStrictEqual(commands(), ['begin_exclusion'], 'nothing is open, so nothing to close');
            await zwave(EXCLUDING);
            await result(ok());
            assert.deepStrictEqual(commands(), ['begin_exclusion', 'stop_exclusion']);
            assert.ok(deadline() > 0);
            await result(ok());
            await zwave(IDLE);
            assert.strictEqual(removal.active, false);
            assert.strictEqual(deadline(), 0);
            assert.strictEqual(adapter.states['info.removal_state'], undefined);
        });

        it('opened, but the answer never came: closed at the limit, then free again', async () => {
            await start({ node: 13, mode: 'button' });
            await zwave(EXCLUDING);
            await pass(REMOVAL_TIME);
            assert.deepStrictEqual(commands(), ['begin_exclusion', 'stop_exclusion']);
            await result(ok());
            await zwave(IDLE);
            await pass(STOP_RETRY_TIME);
            assert.strictEqual(removal.active, false);
            assert.strictEqual(commands().length, 2);
        });

        it('a node that leaves during a late exclusion is not deleted', async () => {
            await start({ node: 13, mode: 'button' });
            await pass(ANSWER_TIME);
            await zwave(EXCLUDING);
            await result(ok());
            assert.strictEqual(removal.isTarget(13), false);
            await nodeRemoved(13);
            await zwave(IDLE);
            assert.deepStrictEqual(adapter.deleted, []);
        });

        it('a command that waited too long in the queue opens nothing', async () => {
            const request = new RemovalRequest(() => {});
            await pass(ANSWER_TIME);
            for (const message of [{ node: 13, mode: 'button' }, { node: 13, mode: 'gone' }, { node: 99, mode: 'gone' }]) {
                await removal.start(message, request);
            }
            assert.deepStrictEqual(adapter.sent, []);
            assert.deepStrictEqual(adapter.deleted, []);
            assert.strictEqual(removal.active, false);
            assert.strictEqual(deadline(), 0);
        });
    });

    describe('end of an open exclusion', () => {
        it('closes itself after 120 s and repeats a refused stop until Z-Wave JS is idle', async () => {
            await open();
            await pass(REMOVAL_TIME - 1);
            assert.deepStrictEqual(commands(), ['begin_exclusion']);
            await pass(1);
            assert.deepStrictEqual(commands(), ['begin_exclusion', 'stop_exclusion']);
            await result(refused('Controller_ExclusionFailed', 'The exclusion could not be stopped.'));
            assert.strictEqual(state().step, 'open');
            await pass(STOP_RETRY_TIME);
            await result(refused('Controller_ExclusionFailed', 'The exclusion could not be stopped.'));
            await pass(STOP_RETRY_TIME);
            assert.strictEqual(commands().filter(c => c === 'stop_exclusion').length, 3);
            assert.strictEqual(adapter.logs.filter(l => l.startsWith('warn: Removal not closed')).length, 1);
            await result(ok());
            assert.strictEqual(state().step, 'open', 'the end is only known when Z-Wave JS is idle');
            await zwave(IDLE);
            assert.deepStrictEqual([state().step, state().end], ['idle', 'timeout']);
        });

        it('a node that leaves in the last second counts, not the timeout', async () => {
            await open();
            await pass(REMOVAL_TIME);
            await nodeRemoved(13);
            await zwave(IDLE);
            await result(ok(false));
            assert.strictEqual(state().end, 'removed');
        });

        it('stopRemoval: answered after the end is written', async () => {
            await open();
            adapter.states['info.sendMessageAllowed'].val = false;
            const { answers, seen } = await stop();
            assert.deepStrictEqual(commands(), ['begin_exclusion', 'stop_exclusion']);
            await result(ok());
            assert.deepStrictEqual(answers, []);
            await zwave(IDLE);
            assert.deepStrictEqual(answers, [{ ok: true }]);
            assert.deepStrictEqual([seen[0].step, seen[0].end], ['idle', 'stopped']);
        });

        it('stopRemoval refused: error, stays open and still ends with the timeout', async () => {
            await open();
            const { answers } = await stop();
            await result(refused('Controller_ExclusionFailed', 'The exclusion could not be stopped.'));
            assert.deepStrictEqual(answers, [{ ok: false, error: 'error' }]);
            assert.strictEqual(state().step, 'open');
            await pass(REMOVAL_TIME);
            await zwave(IDLE);
            assert.strictEqual(state().end, 'timeout');
        });

        it('stopRemoval with nothing open: ok, nothing sent or written', async () => {
            const { answers } = await stop();
            assert.deepStrictEqual(answers, [{ ok: true }]);
            assert.deepStrictEqual(adapter.sent, []);
            assert.strictEqual(adapter.states['info.removal_state'], undefined);
        });

        it('stopRemoval while the start still waits: opens, then closes', async () => {
            const started = await start({ node: 13, mode: 'button' });
            const stopped = await stop();
            assert.deepStrictEqual(commands(), ['begin_exclusion']);
            await zwave(EXCLUDING);
            await result(ok());
            assert.deepStrictEqual(started.answers, [{ ok: true }]);
            assert.deepStrictEqual(commands(), ['begin_exclusion', 'stop_exclusion']);
            await zwave(IDLE);
            assert.deepStrictEqual(stopped.answers, [{ ok: true }]);
            assert.strictEqual(state().end, 'stopped');
        });

        it('stopRemoval while the start still waits, and the start is refused: ok', async () => {
            await start({ node: 13, mode: 'button' });
            const stopped = await stop();
            await result(ok(false));
            assert.deepStrictEqual(stopped.answers, [{ ok: true }]);
        });
    });

    describe('mode gone', () => {
        it('answers as soon as it is sent, with the state written before', async () => {
            const { answers, seen } = await start({ node: 13, mode: 'gone' });
            assert.deepStrictEqual(
                adapter.sent.map(({ command, nodeId }) => ({ command, nodeId })),
                [{ command: 'controller.remove_failed_node', nodeId: 13 }],
            );
            assert.deepStrictEqual(answers, [{ ok: true }]);
            assert.deepStrictEqual([seen[0].step, seen[0].endsAt, seen[0].end], ['removing', 0, 'none']);
            assert.strictEqual(deadline(), 0, 'no exclusion was opened');
        });

        it('removed: result or event first, reported when Z-Wave JS is idle', async () => {
            for (const order of ['event first', 'result first']) {
                adapter.objects.nodeID_013 = { common: { name: 'Switch hall' } };
                adapter.deleted.length = 0;
                await startState();
                await start({ node: 13, mode: 'gone' });
                await zwave(BUSY);
                if (order === 'result first') {
                    await result({ success: true, result: {} });
                    assert.strictEqual(state().step, 'removing', order);
                }
                await nodeRemoved(13, 2);
                assert.strictEqual(state().step, 'removing', order);
                await zwave(IDLE);
                assert.deepStrictEqual([state().end, state().removedName], ['removed', 'Switch hall'], order);
                if (order === 'event first') {
                    assert.strictEqual(await result({ success: true, result: {} }), true, 'own result, already over');
                }
                assert.deepStrictEqual(adapter.deleted, ['nodeID_013'], order);
            }
        });

        it('maps the errors of Z-Wave JS', async () => {
            const cases = [
                [
                    'answers',
                    'RemoveFailedNode_Failed',
                    'The node removal process could not be started because the node responded to a ping. (ZW0360)',
                ],
                ['answers', 'RemoveFailedNode_NodeOK', 'The node could not be removed because it has responded (ZW0361)'],
                [
                    'not_failed',
                    'RemoveFailedNode_Failed',
                    'The node removal process could not be started due to the following reasons:\n· Node 13 is not in the list of failed nodes (ZW0360)',
                ],
                ['failed', 'RemoveFailedNode_Failed', 'The removal process could not be completed (ZW0360)'],
                ['failed', undefined, undefined],
            ];
            for (const [end, code, text] of cases) {
                await start({ node: 13, mode: 'gone' });
                await zwave(BUSY);
                await result(refused(String(code), String(text)));
                assert.strictEqual(state().step, 'removing', 'Z-Wave JS is still busy');
                await zwave(IDLE);
                assert.deepStrictEqual([state().step, state().end, state().removed], ['idle', end, 0], String(text));
            }
            assert.deepStrictEqual(adapter.deleted, []);
        });

        it('a node Z-Wave JS does not know: deletes its objects, end removed', async () => {
            await start({ node: 13, mode: 'gone' });
            await result(refused('Controller_NodeNotFound', 'Node 13 was not found! (ZW0201)'));
            assert.deepStrictEqual([state().step, state().end, state().removedId], ['idle', 'removed', 'nodeID_013']);
            assert.deepStrictEqual(adapter.deleted, ['nodeID_013']);
        });

        it('cannot be stopped, and another node leaving does not count', async () => {
            await start({ node: 13, mode: 'gone' });
            await zwave(BUSY);
            const { answers } = await stop();
            assert.deepStrictEqual(answers, [{ ok: false, error: 'busy' }]);
            await nodeRemoved(7, 2);
            assert.strictEqual(removal.isTarget(7), false);
            await result(refused('RemoveFailedNode_Failed', 'x'));
            await zwave(IDLE);
            assert.strictEqual(state().end, 'failed');
            await pass(REMOVAL_TIME + STOP_RETRY_TIME);
            assert.deepStrictEqual(commands(), ['remove_failed_node'], 'no exclusion to close');
        });
    });

    describe('refused before anything is sent', () => {
        it('bad_request, sending_off, not_connected, controller', async () => {
            const good = { node: 13, mode: 'button' };
            for (const message of [
                undefined,
                null,
                'x',
                {},
                { node: 13 },
                { node: '13', mode: 'button' },
                { node: 0, mode: 'gone' },
                { node: 1.5, mode: 'gone' },
                { node: 13, mode: 'x' },
            ]) {
                assert.deepStrictEqual((await start(message)).answers, [{ ok: false, error: 'bad_request' }]);
            }
            assert.deepStrictEqual((await start({ node: 1, mode: 'gone' })).answers, [{ ok: false, error: 'controller' }]);
            adapter.states['info.sendMessageAllowed'].val = false;
            assert.deepStrictEqual((await start(good)).answers, [{ ok: false, error: 'sending_off' }]);
            adapter.states['info.sendMessageAllowed'].val = true;
            adapter.wsOpen = false;
            assert.deepStrictEqual((await start(good)).answers, [{ ok: false, error: 'not_connected' }]);
            adapter.wsOpen = true;
            await removal.close();
            assert.deepStrictEqual((await start(good)).answers, [{ ok: false, error: 'not_connected' }]);
            assert.deepStrictEqual(adapter.sent, []);
            assert.strictEqual(adapter.states['info.removal_state'], undefined);
        });

        it('busy: inclusion, another removal, or Z-Wave JS itself; also for leftover objects', async () => {
            const busy = [{ ok: false, error: 'busy' }];
            const all = [
                { node: 13, mode: 'button' },
                { node: 13, mode: 'gone' },
                { node: 99, mode: 'gone' },
            ];
            const allBusy = async (/** @type {string} */ why) => {
                for (const message of all) {
                    assert.deepStrictEqual((await start(message)).answers, busy, why);
                }
            };
            adapter.inclusionController.active = true;
            await allBusy('inclusion');
            adapter.inclusionController.active = false;
            for (const s of [INCLUDING, EXCLUDING, BUSY]) {
                await zwave(s);
                await allBusy(`Z-Wave JS ${s}`);
            }
            await zwave(IDLE);
            assert.deepStrictEqual(adapter.sent, []);
            await open();
            await allBusy('removal open');
            assert.deepStrictEqual(commands(), ['begin_exclusion']);
            assert.deepStrictEqual(adapter.deleted, []);
        });

        it('without a node list nothing is taken as gone', async () => {
            await startState(IDLE, []);
            await start({ node: 13, mode: 'gone' });
            assert.deepStrictEqual(commands(), ['remove_failed_node']);
            assert.deepStrictEqual(adapter.deleted, []);
        });

        it('keeps track of the nodes: joined, left, replaced', async () => {
            await removal.onEvent({ event: 'node added', node: { nodeId: 20 } });
            await nodeRemoved(7, 3);
            await nodeRemoved(13, 0);
            for (const [node, sent] of [
                [20, ['begin_exclusion']],
                [7, ['begin_exclusion']],
                [13, []],
            ]) {
                adapter.sent.length = 0;
                await start({ node, mode: 'button' });
                assert.deepStrictEqual(commands(), sent, `node ${node}`);
                if (adapter.sent.length > 0) {
                    await result(ok(false));
                }
            }
        });
    });

    describe('lost connection and restart', () => {
        it('disconnected while open; still open after the reconnect: closed at once, start is busy until then', async () => {
            await open();
            const stopped = await stop();
            await removal.close();
            assert.deepStrictEqual([state().step, state().endsAt, state().end], ['idle', 0, 'disconnected']);
            assert.deepStrictEqual(stopped.answers, [{ ok: false, error: 'not_connected' }]);
            assert.ok(deadline() > 0, 'kept for the reconnect');
            adapter.sent.length = 0;
            await startState(EXCLUDING);
            assert.deepStrictEqual(commands(), ['stop_exclusion']);
            assert.deepStrictEqual((await start({ node: 13, mode: 'gone' })).answers, [{ ok: false, error: 'busy' }]);
            await pass(STOP_RETRY_TIME);
            assert.deepStrictEqual(commands(), ['stop_exclusion', 'stop_exclusion'], 'repeated without an answer');
            await zwave(IDLE);
            assert.strictEqual(deadline(), 0);
            assert.strictEqual(removal.active, false);
            assert.strictEqual(state().end, 'disconnected', 'not overwritten');
        });

        it('disconnected and closed meanwhile: nothing sent; left the network meanwhile: the next start says so', async () => {
            await open();
            await removal.close();
            adapter.sent.length = 0;
            await startState(IDLE, [1, 7]);
            assert.strictEqual(deadline(), 0);
            assert.deepStrictEqual(adapter.sent, []);
            await start({ node: 13, mode: 'button' });
            assert.strictEqual(state().end, 'removed');
            assert.deepStrictEqual(adapter.deleted, ['nodeID_013']);
        });

        it('an exclusion opened by another program is not closed', async () => {
            await removal.close();
            await startState(EXCLUDING);
            await pass(REMOVAL_TIME + STOP_RETRY_TIME);
            assert.deepStrictEqual(adapter.sent, []);
        });

        it('the node had already left when the connection broke: removed or other', async () => {
            await open();
            await nodeRemoved(13);
            await removal.close();
            assert.strictEqual(state().end, 'removed');
            assert.deepStrictEqual(adapter.deleted, ['nodeID_013']);
        });

        it('mode gone: the result counts if it is known, otherwise disconnected', async () => {
            await start({ node: 13, mode: 'gone' });
            await zwave(BUSY);
            await removal.close();
            assert.strictEqual(state().end, 'disconnected');
            await startState();
            await start({ node: 13, mode: 'gone' });
            await zwave(BUSY);
            await result(refused('RemoveFailedNode_NodeOK', 'x'));
            await removal.close();
            assert.strictEqual(state().end, 'answers');
        });

        it('the start waits for its answer when the connection breaks: not_connected, state unchanged', async () => {
            const { answers } = await start({ node: 13, mode: 'button' });
            await removal.close();
            assert.deepStrictEqual(answers, [{ ok: false, error: 'not_connected' }]);
            assert.strictEqual(adapter.states['info.removal_state'], undefined);
            assert.ok(deadline() > 0);
        });

        it('adapter restart: disconnected, and the exclusion of the last run is closed', async () => {
            await open();
            removal.allTimerClear();
            adapter.sent.length = 0;
            removal = new RemovalController(adapter);
            await removal.restore();
            await removal.close();
            assert.deepStrictEqual([state().step, state().end, state().node], ['idle', 'disconnected', 13]);
            await startState(EXCLUDING);
            assert.deepStrictEqual(commands(), ['stop_exclusion']);
        });

        it('restore: unreadable or empty states are ignored', async () => {
            for (const val of [null, '', 'x', '[]', '{"v":2,"step":"open"}']) {
                adapter.states['info.removal_state'] = { val, ack: true };
                removal = new RemovalController(adapter);
                await removal.restore();
                await removal.close();
                assert.strictEqual(adapter.states['info.removal_state'].val, val);
            }
        });

        it('adapter stop: disconnected, also if Z-Wave JS still reports the end; a node that left counts', async () => {
            await open();
            removal.stopOnUnload();
            await removal.onEvent({ event: 'exclusion stopped' });
            await zwave(IDLE);
            assert.strictEqual(state().end, 'disconnected');
            await open();
            removal.stopOnUnload();
            await nodeRemoved(13);
            await zwave(IDLE);
            assert.strictEqual(state().end, 'removed');
        });

        it('adapter stop: closes its own open exclusion, no timer is left', async () => {
            removal.stopOnUnload();
            assert.deepStrictEqual(adapter.sent, []);
            await open();
            removal.stopOnUnload();
            assert.deepStrictEqual(commands(), ['begin_exclusion', 'stop_exclusion']);
            await removal.close();
            removal.allTimerClear();
            await pass(REMOVAL_TIME + STOP_RETRY_TIME);
            assert.strictEqual(commands().length, 2);
        });
    });
});
