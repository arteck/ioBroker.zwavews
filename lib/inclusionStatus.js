'use strict';

const utils = require('./utils');

/** Auswahl in info.inclusion_security -> InclusionStrategy aus zwave-js. */
const INCLUSION_STRATEGIES = { default: 0, s2: 4, s0: 3, insecure: 2 };

/** SecurityClass aus zwave-js -> Wert in info.inclusion_state (unbekannt = leer). */
const SECURITY_LEVELS = { '-1': 'none', 0: 's2_unauth', 1: 's2_auth', 2: 's2_access', 7: 's0' };

/** SecurityBootstrapFailure aus zwave-js (0-9) -> Wert in info.inclusion_state. */
const SECURITY_ERRORS = [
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

/** Diese Fehler gibt es in zwave-js nur beim S2-Schlüsselaustausch; die übrigen auch bei S0. */
const S2_ONLY_ERRORS = [
    'cancelled',
    'no_callbacks',
    'wrong_parameters',
    'device_cancelled',
    'wrong_pin',
    'wrong_level',
];

/** NodeStatus.Dead aus zwave-js. */
const NODE_STATUS_DEAD = 3;

/** CommandClass "Security 2" aus zwave-js. */
const COMMAND_CLASS_SECURITY_2 = 0x9f;

/** So viele Geräte stehen höchstens in info.inclusion_state (die neuesten zuerst). */
const MAX_DEVICES = 10;

/**
 * @returns {{v: number, step: string, security: string, endsAt: number, dsk: string, end: string, endReason: string, devices: any[]}}
 *   info.inclusion_state, bevor ein Gerät angelernt wurde
 */
function initialState() {
    return { v: 1, step: 'idle', security: 'default', endsAt: 0, dsk: '', end: 'none', endReason: '', devices: [] };
}

/**
 * Zustand des Anlernens in festen Werten für Bedienoberflächen und Skripte: info.inclusion_state, ein JSON,
 * das immer ganz geschrieben wird (Aufbau: README, "Inclusion of new devices"). Texte für Menschen stehen
 * in info.inclusion_message.
 *
 * Der InclusionController meldet, was der Adapter selbst tut (öffnen, beenden, PIN, abgelehnter Start);
 * die Schritte der Geräte kommen aus den Events von Z-Wave JS (onEvent) und aus onNodeReady.
 */
class InclusionStatus {
    /**
     * @param {object}       adapter Die ioBroker-Adapter-Instanz
     * @param {() => number} now     Uhr in Millisekunden
     */
    constructor(adapter, now) {
        this.adapter = adapter;
        this.now = now;
        this.value = initialState();
        // warum das offene Anlernen gerade beendet wird (stopped, timeout, disconnected); leer = nicht vom Adapter
        this.endCause = '';
        // gefundene Knoten, die laut "node found" kein S2 können (nur ein S0-Schlüsselaustausch ist möglich)
        this.nodesWithoutS2 = new Set();
    }

    /** Beim Adapterstart (vor disconnected): übernimmt den Zustand des letzten Laufs, wenn er lesbar ist. */
    async restore() {
        const state = await this.adapter.getStateAsync('info.inclusion_state');
        let last;
        try {
            last = JSON.parse(String(state && state.val));
        } catch {
            return;
        }
        if (last && last.v === this.value.v && Array.isArray(last.devices)) {
            Object.assign(this.value, last);
            this.value.devices = last.devices.filter(d => d && typeof d.node === 'number');
        }
    }

    /**
     * Schreibt den geänderten Zustand.
     *
     * @param {object} changes Geänderte Felder
     */
    async update(changes) {
        Object.assign(this.value, changes);
        await this.adapter.setStateChangedAsync('info.inclusion_state', JSON.stringify(this.value), true);
    }

    /**
     * Startzustand von Z-Wave JS nach jedem Verbinden: gleicht ab, was ohne Verbindung geschehen ist.
     * Fertig ausgelesene Geräte meldet main.js danach mit onNodeReady.
     *
     * @param {any[] | undefined} nodes Alle Knoten von Z-Wave JS
     * @param {boolean} busy true, wenn Z-Wave JS gerade ein Gerät aufnimmt (InclusionState.Busy)
     */
    async onStartState(nodes, busy) {
        let { devices, step } = this.value;
        // der Controller selbst ist immer dabei: eine leere Liste sagt nichts über die Geräte
        if (Array.isArray(nodes) && nodes.length > 0) {
            devices = devices.filter(d => nodes.some(n => n.nodeId === d.node));
            for (const node of nodes) {
                const device = devices.find(d => d.node === node.nodeId);
                const reading = device && (device.step === 'secured' || device.step === 'reading');
                if (reading && node.ready !== true && node.status === NODE_STATUS_DEAD) {
                    Object.assign(device, { step: 'failed', error: 'not_reachable', doneAt: this.now() });
                }
            }
        }
        // die Schlüsselvergabe von vor dem Verbindungsverlust läuft noch: bis dahin ist kein neuer Start möglich
        if (busy && devices.length > 0 && devices[0].error === 'disconnected') {
            step = 'securing';
        }
        await this.update({ step, devices });
    }

    /** Ein Start wurde angefragt: das Ergebnis des vorigen gilt nicht mehr. */
    async starting() {
        await this.update({ end: 'none', endReason: '' });
    }

    /**
     * Z-Wave JS nimmt neue Geräte an.
     *
     * @param {number} endsAt     Ende (ms), wenn der Adapter das Anlernen geöffnet hat; sonst 0
     * @param {string} [security] Auswahl; ohne Angabe bleibt sie, wie sie war
     */
    async opened(endsAt, security = this.value.security) {
        this.endCause = '';
        await this.update({ step: 'open', security, endsAt, dsk: '', end: 'none', endReason: '' });
    }

    /** Z-Wave JS ist wieder frei: ohne gefundenes Gerät steht in end, warum das Anlernen zu Ende ist. */
    async closed() {
        if (this.value.step === 'idle') {
            return;
        }
        const end = this.value.step === 'open' ? { end: this.endCause || 'stopped', endReason: '' } : {};
        await this.update({ step: 'idle', endsAt: 0, dsk: '', ...end });
    }

    /**
     * Ein Start wurde abgelehnt oder konnte nicht gesendet werden.
     *
     * @param {string} endReason busy, sending_off, not_connected oder error
     */
    async refused(endReason) {
        await this.update({ end: 'refused', endReason });
    }

    /**
     * Die Verbindung zu Z-Wave JS ist weg (auch Start und Stopp des Adapters). Ein Gerät mitten in der
     * Schlüsselvergabe gilt als gescheitert, weil Z-Wave JS seine Fragen nur an die alte Verbindung schickt.
     * Geräte, die gerade ausgelesen werden, bleiben stehen: Z-Wave JS liest sie weiter aus.
     *
     * @param {string} starting Auswahl eines Starts, der noch auf seine Antwort wartet (er kann trotzdem noch
     *                          öffnen); sonst leer
     */
    async disconnected(starting) {
        const end = starting || this.value.step !== 'idle' ? { end: 'disconnected', endReason: '' } : {};
        const security = starting || this.value.security;
        const devices = this.value.devices.map(d =>
            d.step === 'found' ? { ...d, step: 'failed', error: 'disconnected', doneAt: this.now() } : d,
        );
        await this.update({ step: 'idle', endsAt: 0, dsk: '', security, ...end, devices });
    }

    /**
     * Wertet ein Event von Z-Wave JS aus, nachdem der InclusionController es verarbeitet hat.
     *
     * @param {object} event Das Event (messageObj.event)
     */
    async onEvent(event) {
        switch (event.event) {
            case 'inclusion started':
                if (typeof event.strategy === 'number') {
                    // auch von anderen Clients geöffnet; SmartStart zählt als default (S2 mit Schlüsseln aus der Liste)
                    const found = Object.entries(INCLUSION_STRATEGIES).find(([, s]) => s === event.strategy);
                    await this.update({ security: found ? found[0] : 'default' });
                }
                break;
            case 'inclusion failed':
                await this.update({ step: 'idle', endsAt: 0, dsk: '', end: 'failed', endReason: '' });
                break;
            case 'inclusion aborted':
                // Z-Wave JS ist noch beschäftigt, bis es das Gerät ohne Schlüssel aufgenommen hat
                await this.update({
                    step: this.value.step === 'pin' ? 'securing' : this.value.step,
                    dsk: '',
                    end: 'aborted',
                    endReason: '',
                });
                break;
            case 'node found':
                await this.onNodeFound(event.node);
                break;
            case 'node added':
                await this.onNodeAdded(event.node, event.result);
                break;
            case 'node removed':
                if (event.node && this.device(event.node.nodeId)) {
                    await this.update({ devices: this.value.devices.filter(d => d.node !== event.node.nodeId) });
                }
                break;
            case 'interview started':
                await this.updateDevice(event.nodeId, { step: 'reading', error: '', doneAt: 0 });
                break;
            case 'interview failed':
                // ein nicht endgültiger Fehlschlag wird von Z-Wave JS wiederholt
                if (!(event.args && event.args.isFinal === false)) {
                    await this.updateDevice(event.nodeId, {
                        step: 'failed',
                        // ohne Zählung der Versuche: Z-Wave JS führt den Knoten als tot
                        error: event.args && event.args.attempt ? 'attempts' : 'not_reachable',
                        doneAt: this.now(),
                    });
                }
                break;
            default:
                break;
        }
    }

    /**
     * Ein Gerät wurde gefunden; Z-Wave JS vergibt jetzt die Schlüssel.
     *
     * @param {{nodeId?: number, supportedCCs?: number[]}} node Der Knoten aus "node found"
     */
    async onNodeFound(node) {
        if (!node || typeof node.nodeId !== 'number') {
            return;
        }
        // beim Ersetzen eines Knotens fehlt supportedCCs: dann ist es unbekannt
        if (Array.isArray(node.supportedCCs) && !node.supportedCCs.includes(COMMAND_CLASS_SECURITY_2)) {
            this.nodesWithoutS2.add(node.nodeId);
        } else {
            this.nodesWithoutS2.delete(node.nodeId);
        }
        // ohne offenes Anlernen (z.B. von einem anderen Z-Wave-Controller angelernt) gilt die letzte Auswahl nicht
        const security = this.value.step === 'open' ? this.value.security : 'default';
        const devices = this.withNewDevice(node.nodeId, security);
        await this.update({ step: 'securing', security, endsAt: 0, end: 'none', endReason: '', devices });
    }

    /**
     * Ein Gerät ist beigetreten. Nach einem gescheiterten S2-Schlüsselaustausch liest Z-Wave JS es nicht aus
     * ("has failed S2 bootstrapping and cannot be interviewed"): dann ist es hier zu Ende. Ist nicht sicher, ob
     * es S2 oder S0 war, gilt es auch als gescheitert: liest Z-Wave JS das Gerät doch aus (nach S0 oder in
     * älteren Versionen), holt "interview started" es zurück; aus "secured" käme es ohne Interview nie heraus.
     *
     * @param {{nodeId?: number, highestSecurityClass?: number}} node     Der Knoten aus "node added"
     * @param {{lowSecurity?: boolean, lowSecurityReason?: number}} result Das Ergebnis aus "node added"
     */
    async onNodeAdded(node, result) {
        if (!node || typeof node.nodeId !== 'number') {
            return;
        }
        if (!this.device(node.nodeId)) {
            // "node found" kam, als der Adapter nicht verbunden war: die Auswahl ist unbekannt
            this.value.security = 'default';
            this.value.devices = this.withNewDevice(node.nodeId, 'default');
        }
        const securityError =
            result && result.lowSecurity ? SECURITY_ERRORS[Number(result.lowSecurityReason)] || 'unknown' : '';
        const { chosen } = this.device(node.nodeId);
        const onlyS0 = chosen === 's0' || chosen === 'insecure' || this.nodesWithoutS2.has(node.nodeId);
        const unread =
            S2_ONLY_ERRORS.includes(securityError) || (['no_keys', 'timeout', 'unknown'].includes(securityError) && !onlyS0);
        await this.updateDevice(node.nodeId, {
            step: unread ? 'failed' : 'secured',
            security: SECURITY_LEVELS[Number(node.highestSecurityClass)] || '',
            securityError,
            error: unread ? 'not_secured' : '',
            joinedAt: this.now(),
            doneAt: unread ? this.now() : 0,
        });
    }

    /**
     * Ein Knoten ist ausgelesen und seine Objekte sind angelegt ("ready"-Event oder Startzustand).
     *
     * @param {{nodeId?: number, highestSecurityClass?: number}} node Der Knoten
     */
    async onNodeReady(node) {
        const device = node ? this.device(node.nodeId) : undefined;
        if (device) {
            const security = SECURITY_LEVELS[Number(node.highestSecurityClass)] || device.security;
            await this.updateDevice(device.node, { step: 'ready', security, error: '', doneAt: this.now() });
        }
    }

    /**
     * @param {number | undefined} nodeId Knotennummer
     * @returns {any} Das Gerät in info.inclusion_state, falls es dort steht
     */
    device(nodeId) {
        return this.value.devices.find(d => d.node === nodeId);
    }

    /**
     * Ändert ein Gerät, das hier angelernt wurde. Ein fertiges Gerät bleibt fertig (spätere Interviews zählen nicht).
     *
     * @param {number | undefined} nodeId  Knotennummer
     * @param {object}             changes Geänderte Felder
     */
    async updateDevice(nodeId, changes) {
        const device = this.device(nodeId);
        if (device && device.step !== 'ready') {
            Object.assign(device, changes);
            await this.update({});
        }
    }

    /**
     * @param {number} nodeId Knotennummer
     * @param {string} chosen Auswahl, mit der es angelernt wird
     * @returns {any[]} Die Geräteliste mit diesem Gerät als neuestem
     */
    withNewDevice(nodeId, chosen) {
        const device = {
            node: nodeId,
            id: utils.formatNodeId(nodeId),
            step: 'found',
            chosen,
            security: '',
            securityError: '',
            error: '',
            foundAt: this.now(),
            joinedAt: 0,
            doneAt: 0,
        };
        return [device, ...this.value.devices.filter(d => d.node !== nodeId)].slice(0, MAX_DEVICES);
    }
}

module.exports = { InclusionStatus, INCLUSION_STRATEGIES, MAX_DEVICES };
