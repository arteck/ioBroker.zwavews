'use strict';

const utils = require('./utils');
const { nodeReplacedReasons } = require('./constants');

/** Sekunden, die das Abmelden offen bleibt, bevor der Adapter es selbst beendet. */
const REMOVAL_TIME = 120;

/** Sekunden zwischen zwei Versuchen, ein abgelaufenes Abmelden zu beenden. */
const STOP_RETRY_TIME = 10;

/** Sekunden, nach denen ein Befehl spätestens beantwortet ist (der Absender wartet 5). */
const ANSWER_TIME = 4;

/** InclusionState aus zwave-js, in denen Z-Wave JS beschäftigt ist (Idle 0 und SmartStart 4 sind frei). */
const INCLUSION_STATE_INCLUDING = 1;
const INCLUSION_STATE_EXCLUDING = 2;
const INCLUSION_STATE_BUSY = 3;

/** RemoveNodeReason.Excluded aus zwave-js: am Gerät abgemeldet, während das Abmelden offen war. */
const REASON_EXCLUDED = 0;

/** Ein Befehl per sendTo: wird genau einmal beantwortet, nach ANSWER_TIME Sekunden mit "error". */
class RemovalRequest {
    /**
     * @param {(answer: {ok: boolean, error?: string}) => void} answer Schickt die Antwort an den Absender
     */
    constructor(answer) {
        this.answer = answer;
        this.open = true;
        this.timer = setTimeout(() => this.reply('error'), ANSWER_TIME * 1000);
    }

    /**
     * Hält die Zeit an, weil die Antwort feststeht und gleich kommt (vorher wird noch der Zustand geschrieben).
     *
     * @returns {boolean} false, wenn die Zeit schon abgelaufen und der Befehl beantwortet ist
     */
    claim() {
        clearTimeout(this.timer);
        return this.open;
    }

    /**
     * @param {string} [error] Fester Fehlerwert; ohne Angabe ist die Antwort { ok: true }
     */
    reply(error) {
        clearTimeout(this.timer);
        if (this.open) {
            this.open = false;
            this.answer(error ? { ok: false, error } : { ok: true });
        }
    }
}

/**
 * Entfernt ein Gerät aus dem Z-Wave-Netz (Befehle startRemoval und stopRemoval, Zustand in
 * info.removal_state, Aufbau: README, "Removal of devices"). Zwei Wege:
 * - button: Z-Wave JS wartet auf den Tastendruck am Gerät (Exclusion). Das meldet jedes Gerät ab, an dem
 *   gedrückt wird, auch ein anderes als das gewünschte.
 * - gone: das Gerät ist nicht mehr erreichbar, Z-Wave JS streicht es aus dem Stick (remove_failed_node).
 *
 * Ein offenes Abmelden schließt der Adapter nach REMOVAL_TIME Sekunden selbst, weil Z-Wave JS dafür keine
 * eigene Zeitgrenze hat, und wiederholt das alle STOP_RETRY_TIME Sekunden, bis Z-Wave JS es als geschlossen
 * meldet. Die Frist steht auch in info.removal_deadline: ist das Abmelden nach einem Verbindungsverlust oder
 * Neustart noch offen, beendet der Adapter es sofort.
 *
 * Wie ein Abmelden ausging, steht erst fest, wenn Z-Wave JS wieder frei ist: "exclusion stopped" kommt vor
 * "node removed". Ergebnisse können ihre Events überholen, deshalb zählt "frei" erst, nachdem Z-Wave JS
 * das Abmelden als offen gemeldet hat.
 *
 * Alle Methoden laufen im Mutex von messageParse (siehe removalRun in main.js), außer stopOnUnload und allTimerClear.
 */
class RemovalController {
    /**
     * @param {any}          adapter Die ioBroker-Adapter-Instanz
     * @param {() => number} [now]   Uhr in Millisekunden (für Tests austauschbar)
     */
    constructor(adapter, now = Date.now) {
        this.adapter = adapter;
        this.now = now;
        // info.removal_state
        this.value = {
            v: 1,
            step: 'idle',
            node: 0,
            mode: 'button',
            startedAt: 0,
            endsAt: 0,
            end: 'none',
            removed: 0,
            removedId: '',
            removedName: '',
        };
        // true, sobald der Startzustand aus start_listening vorliegt; false nach Verbindungsverlust
        this.connected = false;
        // letzter von Z-Wave JS gemeldeter InclusionState
        this.zwaveState = 0;
        // Knotennummer des Sticks
        this.ownNodeId = 0;
        // Knoten, die Z-Wave JS kennt (null = unbekannt)
        /** @type {Set<number> | null} */
        this.nodes = null;
        // laufendes Entfernen, siehe newRun
        /** @type {any} */
        this.run = null;
        // offene Anfragen an Z-Wave JS: messageId -> { kind: begin, gone oder stop, run }
        this.pending = new Map();
        // Zeitpunkt (ms), zu dem der Adapter das selbst geöffnete Abmelden schließt; 0 = keins offen
        this.deadline = 0;
        /** @type {NodeJS.Timeout | null} */
        this.timer = null;
        // true nach allTimerClear(): kein neuer Timer mehr
        this.unloaded = false;
    }

    /** @returns {boolean} true, solange ein Entfernen offen ist oder läuft (dann ist kein Anlernen möglich) */
    get active() {
        return this.run !== null;
    }

    /** Beim Adapterstart (vor close): übernimmt Zustand und Frist des letzten Laufs. */
    async restore() {
        const state = await this.adapter.getStateAsync('info.removal_state');
        try {
            const last = JSON.parse(String(state && state.val));
            if (last && last.v === this.value.v) {
                Object.assign(this.value, last);
            }
        } catch {
            // noch nie geschrieben: Anfangswert
        }
        const deadline = await this.adapter.getStateAsync('info.removal_deadline');
        if (deadline && typeof deadline.val === 'number') {
            this.deadline = deadline.val;
        }
    }

    /**
     * Übernimmt den Startzustand aus dem Ergebnis von start_listening (nach jedem Verbinden).
     *
     * @param {any} state result.state von start_listening
     */
    async onStartState(state) {
        const controller = state.controller || {};
        this.connected = true;
        this.zwaveState = controller.inclusionState || 0;
        this.ownNodeId = controller.ownNodeId || 0;
        // der Stick selbst ist immer dabei: eine leere Liste sagt nichts über die Geräte
        this.nodes = state.nodes.length > 0 ? new Set(state.nodes.map((/** @type {any} */ n) => n.nodeId)) : null;
        if (this.zwaveState !== INCLUSION_STATE_EXCLUDING) {
            await this.setDeadline(0);
        } else if (this.deadline > 0) {
            this.adapter.log.info('Removal still open after a reconnect or restart: closing it');
            this.run = { ...this.newRun(0, 'button', null), late: true, begun: true, seenOpen: true };
            await this.closeNow();
        }
    }

    /**
     * Befehl startRemoval { node, mode }.
     *
     * @param {any}            message Der Inhalt des Befehls
     * @param {RemovalRequest} request Zum Antworten
     */
    async start(message, request) {
        const { node, mode } = message || {};
        const error = await this.refusal(node, mode);
        if (error) {
            request.reply(error);
            return;
        }
        if (this.nodes && !this.nodes.has(node)) {
            // hat das Netz schon verlassen: nur noch die Objekte aufräumen
            if (request.claim()) {
                this.run = { ...this.newRun(node, mode, request), shown: true };
                Object.assign(this.value, { node, mode, startedAt: this.now() });
                await this.finish('removed');
            }
            return;
        }
        if (mode === 'button') {
            // schon vor dem Senden vormerken: endet der Prozess vor der Antwort, beendet der nächste Start
            // ein noch offenes Abmelden
            await this.setDeadline(this.now() + REMOVAL_TIME * 1000);
        }
        // Zeit abgelaufen, während der Befehl in der Warteschlange stand: nichts mehr öffnen
        const run = request.open ? this.newRun(node, mode, request) : null;
        const sent =
            run &&
            (mode === 'button'
                ? this.send('begin', run, 'controller.begin_exclusion')
                : this.send('gone', run, 'controller.remove_failed_node', { nodeId: node }));
        if (!sent) {
            await this.setDeadline(0);
            request.reply('not_connected');
            return;
        }
        this.run = run;
        if (mode === 'gone') {
            request.claim();
            await this.show('removing');
            request.reply();
        } else {
            // kommt nie eine Antwort, gibt closeNow das Entfernen wieder frei
            this.startTimer(REMOVAL_TIME);
        }
    }

    /**
     * Befehl stopRemoval: beendet ein offenes Abmelden. Wird nie durch info.sendMessageAllowed blockiert.
     *
     * @param {RemovalRequest} request Zum Antworten
     */
    async stop(request) {
        const run = this.run;
        if (!run || run.late) {
            request.reply();
            return;
        }
        if (run.mode === 'gone') {
            // Z-Wave JS kann es nicht abbrechen
            request.reply('busy');
            return;
        }
        run.stops.push(request);
        if (run.shown) {
            await this.stopRun(run);
        }
        // sonst wartet das Öffnen noch auf seine Antwort: onBegin beendet es gleich danach
    }

    /**
     * Wertet ein Event von Z-Wave JS aus, soweit es das Entfernen betrifft.
     *
     * @param {any} event Das Event (messageObj.event)
     */
    async onEvent(event) {
        const run = this.run;
        const nodeId = event.node ? event.node.nodeId : undefined;
        switch (event.event) {
            case 'inclusion state changed':
                this.zwaveState = event.state;
                if (run && event.state === INCLUSION_STATE_EXCLUDING) {
                    run.seenOpen = true;
                }
                await this.settle();
                break;
            case 'exclusion failed':
                if (run && run.mode === 'button') {
                    run.cause = 'failed';
                }
                break;
            case 'node added':
                if (this.nodes && nodeId) {
                    this.nodes.add(nodeId);
                }
                break;
            case 'node removed': {
                // ersetzt: die Nummer bleibt vergeben
                if (!nodeId || nodeReplacedReasons.includes(event.reason)) {
                    break;
                }
                if (this.nodes) {
                    this.nodes.delete(nodeId);
                }
                const excluded = !!run && run.mode === 'button' && event.reason === REASON_EXCLUDED;
                if (run && !run.late && (nodeId === run.node || excluded)) {
                    run.removed = await this.describe(nodeId);
                }
                break;
            }
            default:
                break;
        }
    }

    /**
     * Wertet ein Ergebnis (type "result") aus, wenn es zu einer eigenen Anfrage gehört.
     *
     * @param {any} message Die Ergebnis-Nachricht von Z-Wave JS
     * @returns {Promise<boolean>} true, wenn das Ergebnis zu einer eigenen Anfrage gehörte
     */
    async onResult(message) {
        const request = this.pending.get(message.messageId);
        if (!request) {
            return false;
        }
        this.pending.delete(message.messageId);
        const { kind, run } = request;
        if (kind === 'begin' && !this.run) {
            // Antwort erst, nachdem closeNow aufgegeben hat: ist es jetzt offen, schließt onBegin es gleich
            this.run = run;
            run.seenOpen = this.zwaveState === INCLUSION_STATE_EXCLUDING;
        }
        if (run !== this.run) {
            // das Entfernen ist schon zu Ende
            return true;
        }
        if (kind === 'begin') {
            await this.onBegin(run, message);
        } else if (kind === 'gone') {
            run.cause = message.success === true ? 'removed' : this.goneError(message);
        } else if (message.success !== true) {
            this.onStopRefused(run, message);
        }
        await this.settle();
        return true;
    }

    /**
     * Die Verbindung zu Z-Wave JS ist weg (auch Start und Stopp des Adapters). Steht das Ergebnis schon fest,
     * gilt es; sonst ist unbekannt, wie das Entfernen ausging. Die Frist bleibt stehen, damit ein danach noch
     * offenes Abmelden beendet wird.
     */
    async close() {
        this.connected = false;
        this.nodes = null;
        this.pending.clear();
        this.stopTimer();
        const run = this.run;
        if (run) {
            if (run.request) {
                run.request.reply('not_connected');
            }
            await this.finish(this.outcome(run, 'disconnected'), true);
        } else if (this.value.step !== 'idle') {
            await this.update({ step: 'idle', endsAt: 0, end: 'disconnected' });
        }
    }

    /** Beim Entladen des Adapters: ein offenes Abmelden bei Z-Wave JS beenden, solange die Verbindung noch steht. */
    stopOnUnload() {
        const run = this.run;
        if (run && run.mode === 'button' && this.send('stop', run, 'controller.stop_exclusion')) {
            // meldet Z-Wave JS das Ende noch vor dem Trennen, gilt derselbe Wert wie ohne diese Meldung
            run.cause = run.cause || 'disconnected';
        }
    }

    /** Stoppt alle Timer (beim Entladen des Adapters); danach startet keiner mehr. */
    allTimerClear() {
        this.unloaded = true;
        this.stopTimer();
    }

    /**
     * Entfernt dieses Gerät gerade der Adapter? Dann werden seine Objekte gleich gelöscht statt gekennzeichnet.
     *
     * @param {number} nodeId Knotennummer aus "node removed"
     * @returns {boolean} true, wenn das laufende Entfernen dieses Gerät meint
     */
    isTarget(nodeId) {
        return !!this.run && !this.run.late && this.run.node === nodeId;
    }

    /**
     * @param {number}                node    Knotennummer (0 = Rest eines früheren Laufs)
     * @param {string}                mode    button oder gone
     * @param {RemovalRequest | null} request Der Befehl
     */
    newRun(node, mode, request) {
        return {
            node,
            mode,
            request,
            // Befehle stopRemoval, die noch auf das Ende warten
            stops: [],
            // begin_exclusion ist bestätigt
            begun: false,
            // Z-Wave JS hat das Abmelden als offen gemeldet
            seenOpen: false,
            // steht in info.removal_state
            shown: false,
            // schon mit "error" beantwortet oder Rest eines früheren Laufs: ohne Meldung schließen
            late: false,
            // warum es endet, wenn kein Gerät das Netz verlässt (gone: das Ergebnis)
            cause: '',
            // das Gerät, das das Netz verlassen hat
            /** @type {{removed: number, removedId: string, removedName: string} | null} */
            removed: null,
            stopRefused: false,
        };
    }

    /**
     * @param {any} node Knotennummer aus dem Befehl
     * @param {any} mode Weg aus dem Befehl
     * @returns {Promise<string>} Warum nicht gestartet werden kann; leer = es geht
     */
    async refusal(node, mode) {
        if (!Number.isInteger(node) || node < 1 || !['button', 'gone'].includes(mode)) {
            return 'bad_request';
        }
        const allowed = await this.adapter.getStateAsync('info.sendMessageAllowed');
        if (!allowed || allowed.val !== true) {
            return 'sending_off';
        }
        if (!this.isConnected()) {
            return 'not_connected';
        }
        if (node === this.ownNodeId) {
            return 'controller';
        }
        const zwaveBusy = [INCLUSION_STATE_INCLUDING, INCLUSION_STATE_EXCLUDING, INCLUSION_STATE_BUSY];
        // "gone" lehnt Z-Wave JS während eines Anlernens nicht ab, sondern reiht es ein
        return this.active || this.adapter.inclusionController.active || zwaveBusy.includes(this.zwaveState)
            ? 'busy'
            : '';
    }

    /**
     * Antwort auf begin_exclusion.
     *
     * @param {any} run     Das laufende Entfernen
     * @param {any} message Das Ergebnis
     */
    async onBegin(run, message) {
        run.begun = message.success === true && !!message.result && message.result.success === true;
        if (!run.begun) {
            this.run = null;
            this.stopTimer();
            await this.setDeadline(0);
            // success false im Ergebnis: Z-Wave JS ist gerade mit etwas anderem beschäftigt
            run.request.reply(message.success === true ? 'busy' : 'error');
            this.adapter.log.warn(`Removal not started: ${message.success === true ? 'busy' : this.reason(message)}`);
            run.stops.forEach((/** @type {RemovalRequest} */ stop) => stop.reply());
            return;
        }
        await this.setDeadline(this.now() + REMOVAL_TIME * 1000);
        if (!run.request.claim()) {
            // schon mit "error" beantwortet
            run.late = true;
            this.adapter.log.warn('Removal opened too late: closing it');
            await this.closeNow();
            return;
        }
        await this.show('open');
        run.request.reply();
        this.startTimer(REMOVAL_TIME);
        if (run.stops.length > 0) {
            await this.stopRun(run);
        }
    }

    /**
     * Z-Wave JS hat das Beenden abgelehnt: das Abmelden bleibt offen, bis die Frist es beendet.
     *
     * @param {any} run     Das laufende Entfernen
     * @param {any} message Das Ergebnis
     */
    onStopRefused(run, message) {
        if (run.cause === 'stopped') {
            run.cause = '';
        }
        run.stops.splice(0).forEach((/** @type {RemovalRequest} */ stop) => stop.reply('error'));
        // weitere Ablehnungen nur ins Debug-Log
        this.adapter.log[run.stopRefused ? 'debug' : 'warn'](`Removal not closed: ${this.reason(message)}`);
        run.stopRefused = true;
    }

    /**
     * stopRemoval für ein offenes Abmelden; beantwortet wird es in finish oder onStopRefused.
     *
     * @param {any} run Das laufende Entfernen
     */
    async stopRun(run) {
        if (this.send('stop', run, 'controller.stop_exclusion')) {
            run.cause = run.cause || 'stopped';
        } else {
            run.stops.splice(0).forEach((/** @type {RemovalRequest} */ stop) => stop.reply('not_connected'));
        }
    }

    /** Beendet das offene Abmelden ohne stopRemoval (Frist, zu spät, Rest eines früheren Laufs), bis es zu ist. */
    async closeNow() {
        const run = this.run;
        if (!run) {
            return;
        }
        if (!run.begun && this.zwaveState !== INCLUSION_STATE_EXCLUDING) {
            // Z-Wave JS hat das Öffnen nie beantwortet (es kann daran scheitern, ohne es zu melden): nichts ist offen
            this.adapter.log.warn('Removal not started: no answer from Z-Wave JS');
            await this.finish('failed');
            return;
        }
        if (this.send('stop', run, 'controller.stop_exclusion')) {
            run.cause = run.cause || 'timeout';
        }
        this.startTimer(STOP_RETRY_TIME);
    }

    /** Beendet das Entfernen, sobald Z-Wave JS wieder frei ist und feststeht, wie es ausging. */
    async settle() {
        const run = this.run;
        if (!run || this.zwaveState === INCLUSION_STATE_EXCLUDING || this.zwaveState === INCLUSION_STATE_BUSY) {
            return;
        }
        const closed = run.mode === 'button' ? run.begun && run.seenOpen : run.removed || run.cause;
        if (closed) {
            // ohne eigenen Grund hat Z-Wave JS selbst geschlossen: das Gerät gehört nicht zu diesem Netz
            await this.finish(this.outcome(run, 'nothing'));
        }
    }

    /**
     * @param {any}    run      Das laufende Entfernen
     * @param {string} fallback Wert, wenn kein Gerät das Netz verlassen hat und kein Grund bekannt ist
     * @returns {string} Wert für "end" in info.removal_state
     */
    outcome(run, fallback) {
        if (run.removed) {
            return run.removed.removed === run.node ? 'removed' : 'other';
        }
        // ohne Verbindung ist nur das Ergebnis von "gone" sicher: ein gesendetes Beenden kam vielleicht nicht an
        return (run.mode === 'gone' || fallback !== 'disconnected') && run.cause ? run.cause : fallback;
    }

    /**
     * Das Entfernen ist zu Ende: Objekte löschen, Zustand schreiben, wartende Befehle beantworten.
     *
     * @param {string}  end    Wert für "end" in info.removal_state
     * @param {boolean} [lost] true, wenn die Verbindung weg ist (die Frist bleibt dann stehen)
     */
    async finish(end, lost = false) {
        const run = this.run;
        this.stopTimer();
        if (!lost) {
            await this.setDeadline(0);
        }
        if (end === 'removed') {
            run.removed = run.removed || (await this.describe(run.node));
            await this.adapter.deleteNode(utils.formatNodeId(run.node));
            if (this.nodes) {
                this.nodes.delete(run.node);
            }
        }
        if (run.shown) {
            await this.update({ step: 'idle', endsAt: 0, end, removed: 0, removedId: '', removedName: '', ...run.removed });
            this.adapter.log.info(`Removal of node ${run.node} ended: ${end}${end === 'other' ? ` (${run.removed.removedId})` : ''}`);
        }
        this.run = null;
        if (run.request) {
            run.request.reply();
        }
        run.stops.forEach((/** @type {RemovalRequest} */ stop) => stop.reply(lost ? 'not_connected' : ''));
    }

    /**
     * Das Entfernen läuft: Zustand schreiben.
     *
     * @param {string} step open oder removing
     */
    async show(step) {
        const { node, mode } = this.run;
        this.run.shown = true;
        await this.update({
            step,
            node,
            mode,
            startedAt: this.now(),
            endsAt: step === 'open' ? this.deadline : 0,
            end: 'none',
            removed: 0,
            removedId: '',
            removedName: '',
        });
        this.adapter.log.info(`Removal of node ${node} started (${mode})`);
    }

    /**
     * @param {any} message Fehlgeschlagenes Ergebnis von remove_failed_node
     * @returns {string} Wert für "end" in info.removal_state
     */
    goneError(message) {
        const reason = this.reason(message);
        this.adapter.log.info(`Node not removed: ${reason}`);
        if (message.zwaveErrorCodeName === 'Controller_NodeNotFound') {
            return 'removed';
        }
        // "antwortet noch" und "nicht als ausgefallen geführt" haben denselben Fehlercode: nur der Text trennt sie
        if (message.zwaveErrorCodeName === 'RemoveFailedNode_NodeOK' || reason.includes('responded to a ping')) {
            return 'answers';
        }
        return reason.includes('not in the list of failed nodes') ? 'not_failed' : 'failed';
    }

    /**
     * @param {any} message Fehlgeschlagenes Ergebnis
     * @returns {string} Der Grund als Text
     */
    reason(message) {
        return String(message.zwaveErrorMessage || message.message || message.errorCode || 'unknown error');
    }

    /**
     * @param {number} nodeId Knotennummer
     * @returns {Promise<{removed: number, removedId: string, removedName: string}>} Das Gerät mit seinem jetzigen Namen
     */
    async describe(nodeId) {
        const removedId = String(utils.formatNodeId(nodeId));
        const obj = await this.adapter.getObjectAsync(removedId);
        const name = obj && obj.common ? obj.common.name : '';
        return { removed: nodeId, removedId, removedName: typeof name === 'string' ? name : (name && name.en) || '' };
    }

    /**
     * Schreibt den geänderten Zustand.
     *
     * @param {object} changes Geänderte Felder
     */
    async update(changes) {
        Object.assign(this.value, changes);
        await this.adapter.setStateChangedAsync('info.removal_state', JSON.stringify(this.value), true);
    }

    /**
     * Setzt die eigene Frist und schreibt sie nach info.removal_deadline (überdauert einen Neustart).
     *
     * @param {number} deadline Zeitpunkt in ms; 0 = kein eigenes Abmelden
     */
    async setDeadline(deadline) {
        this.deadline = deadline;
        await this.adapter.setStateChangedAsync('info.removal_deadline', deadline, true);
    }

    /** @returns {boolean} true, wenn Befehle bei Z-Wave JS ankommen */
    isConnected() {
        const ws = this.adapter.websocketController;
        return this.connected && !!ws && ws.isConnected();
    }

    /**
     * Sendet einen Befehl an Z-Wave JS, aber nur über eine offene Verbindung (nie in den Puffer des
     * WebsocketControllers, der erst nach dem Wiederverbinden sendet).
     *
     * @param {string} kind    begin, gone oder stop
     * @param {any}    run     Das Entfernen, zu dem der Befehl gehört
     * @param {string} command Der Befehl, z.B. "controller.begin_exclusion"
     * @param {object} [args]  Weitere Felder des Befehls
     * @returns {boolean} true, wenn gesendet
     */
    send(kind, run, command, args = {}) {
        if (!this.isConnected()) {
            return false;
        }
        const messageId = utils.genMessageId();
        this.pending.set(messageId, { kind, run });
        this.adapter.websocketController.send(JSON.stringify({ messageId, command, ...args }));
        return true;
    }

    /** @param {number} seconds Nach dieser Zeit wird das offene Abmelden beendet */
    startTimer(seconds) {
        this.stopTimer();
        if (!this.unloaded) {
            this.timer = setTimeout(() => this.adapter.removalRun(() => this.closeNow()), seconds * 1000);
        }
    }

    /** Hält den laufenden Timer an. */
    stopTimer() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }
}

module.exports = { RemovalController, RemovalRequest, REMOVAL_TIME, STOP_RETRY_TIME, ANSWER_TIME };
