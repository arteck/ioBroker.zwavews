'use strict';

const utils = require('./utils');
const { InclusionStatus, INCLUSION_STRATEGIES } = require('./inclusionStatus');

/** Sekunden, die das Anlernen offen bleibt, bevor der Adapter es selbst beendet. */
const INCLUSION_TIME = 240;

/** Sekunden zwischen zwei Versuchen, ein abgelaufenes Anlernen zu beenden (wenn Z-Wave JS das Beenden ablehnt). */
const STOP_RETRY_TIME = 10;

/** InclusionState.Including aus zwave-js (Idle 0, Including 1, Excluding 2, Busy 3, SmartStart 4). */
const INCLUSION_STATE_INCLUDING = 1;

/** InclusionState.Busy aus zwave-js: ein gefundenes Gerät wird aufgenommen (Schlüsselaustausch S0/S2). */
const INCLUSION_STATE_BUSY = 3;

/** Namen der SecurityClass-Werte aus zwave-js (für die Meldungen). */
const SECURITY_CLASS_NAMES = {
    0: 'S2_Unauthenticated',
    1: 'S2_Authenticated',
    2: 'S2_AccessControl',
    7: 'S0_Legacy',
};

/**
 * Anlernen neuer Geräte (Inclusion) über die States
 * info.inclusion (Schalter), info.inclusion_timeout (Restsekunden),
 * info.inclusion_pin (PIN für S2), info.inclusion_security (Verschlüsselung für das nächste Anlernen),
 * info.inclusion_message (letzte Meldung zum Anlernen, für Menschen) und
 * info.inclusion_state (dasselbe in festen Werten, siehe InclusionStatus).
 *
 * Der tatsächliche Zustand kommt immer von Z-Wave JS (inclusionState aus start_listening und
 * den Events); der Schalter wird erst bestätigt (ack), wenn Z-Wave JS das Öffnen bzw. Schließen meldet.
 * Ein vom Adapter geöffnetes Anlernen schließt der Adapter nach INCLUSION_TIME Sekunden selbst,
 * weil Z-Wave JS dafür keine eigene Zeitgrenze hat; lehnt Z-Wave JS das Beenden ab, versucht er es
 * alle STOP_RETRY_TIME Sekunden erneut. Die Frist steht auch in info.inclusion_deadline und überdauert
 * so einen Verbindungsverlust und einen Neustart des Adapters: meldet Z-Wave JS danach noch ein offenes
 * Anlernen, beendet der Adapter es sofort. Weiterführen kann er es nicht, weil Z-Wave JS die Schlüssel-
 * und PIN-Fragen nur an die Verbindung schickt, die das Anlernen geöffnet hat.
 * S2: Der Adapter gewährt die vom Gerät angefragten Sicherheitsklassen und fragt die 5-stellige PIN
 * über info.inclusion_pin ab, aber nur für ein Anlernen, das er in dieser Verbindung geöffnet hat.
 * Diese Zuständigkeit reicht über das Schließen hinaus (Z-Wave JS fragt Schlüssel und PIN erst, nachdem
 * es das Anlernen für das gefundene Gerät geschlossen hat, im Zustand Busy) und endet, sobald Z-Wave JS
 * einen anderen Zustand meldet (Idle direkt vor "node added", auch nach einem Ende ohne Gerät), mit
 * "node added", "inclusion aborted", "inclusion failed", einem Verbindungsverlust oder einem Anlernen,
 * das nicht vom Adapter kommt.
 */
class InclusionController {
    /**
     * Erstellt eine neue InclusionController-Instanz.
     *
     * @param {object}       adapter Die ioBroker-Adapter-Instanz
     * @param {() => number} [now]   Uhr in Millisekunden (für Tests austauschbar)
     */
    constructor(adapter, now = Date.now) {
        this.adapter = adapter;
        this.now = now;
        // letzter von Z-Wave JS gemeldeter Zustand (null = noch unbekannt)
        this.open = null;
        // true, sobald der Startzustand aus start_listening vorliegt; false nach Verbindungsverlust
        this.connected = false;
        // Zeitpunkt (ms), zu dem der Adapter ein selbst geöffnetes Anlernen schließt; 0 = kein eigenes Ende.
        // Steht auch in info.inclusion_deadline, bleibt bei Verbindungsverlust und Neustart stehen und endet
        // erst, wenn Z-Wave JS das Anlernen als geschlossen meldet.
        this.deadline = 0;
        // Zeitpunkt (ms) des letzten Versuchs, ein abgelaufenes Anlernen zu beenden
        this.lastStopTry = 0;
        // true, sobald Z-Wave JS einen dieser Versuche abgelehnt hat (weitere Ablehnungen nur ins Debug-Log;
        // ein Beenden über info.inclusion wird immer gemeldet)
        this.stopRefused = false;
        // true, solange der Adapter Schlüssel- und PIN-Fragen beantwortet (eigenes Anlernen, siehe oben)
        this.ownInclusion = false;
        // Intervall des Sekunden-Countdowns, solange ein selbst geöffnetes Anlernen läuft
        this.countdownTimer = null;
        // true nach allTimerClear(): kein neuer Countdown mehr
        this.unloaded = false;
        // offene Anfragen: messageId -> Art (begin, stop, stop-retry = Beenden nach der Frist, grant, pin)
        this.pending = new Map();
        // true, solange Z-Wave JS auf die PIN wartet
        this.pinRequested = false;
        // in dieser Verbindung beigetretene Knoten (nur für sie gibt es Interview-Meldungen)
        this.joinedNodes = new Set();
        // zuletzt übernommene Auswahl aus info.inclusion_security
        this.security = 'default';
        // info.inclusion_state
        this.status = new InclusionStatus(adapter, now);
    }

    /** @returns {boolean} true, solange ein Anlernen startet, offen ist oder ein Gerät aufnimmt */
    get active() {
        return this.open === true || this.hasPending('begin') || this.status.value.step !== 'idle';
    }

    /**
     * Übernimmt den Startzustand aus dem Ergebnis von start_listening (nach jedem Verbinden).
     *
     * @param {object} state result.state von start_listening
     */
    async onStartState(state) {
        this.connected = true;
        const inclusionState = state && state.controller ? state.controller.inclusionState : undefined;
        await this.status.onStartState(state && state.nodes, inclusionState === INCLUSION_STATE_BUSY);
        if (typeof inclusionState === 'number') {
            await this.setIncluding(inclusionState === INCLUSION_STATE_INCLUDING);
        }
    }

    /**
     * Wertet ein Event von Z-Wave JS aus, soweit es das Anlernen betrifft.
     *
     * @param {object} event Das Event (messageObj.event)
     */
    async onEvent(event) {
        if (!event || typeof event !== 'object') {
            return;
        }
        switch (event.event) {
            case 'inclusion state changed':
                if (typeof event.state === 'number') {
                    if (event.state !== INCLUSION_STATE_INCLUDING && event.state !== INCLUSION_STATE_BUSY) {
                        // Idle (direkt vor "node added" und nach einem Ende ohne Gerät), Excluding, SmartStart:
                        // Schlüssel und PIN des eigenen Anlernens sind vorbei
                        this.ownInclusion = false;
                        this.pinRequested = false;
                        await this.status.closed();
                    }
                    await this.setIncluding(event.state === INCLUSION_STATE_INCLUDING);
                }
                break;
            case 'inclusion started':
                await this.setIncluding(true);
                break;
            case 'inclusion stopped':
                await this.setIncluding(false);
                break;
            case 'inclusion failed':
                this.ownInclusion = false;
                this.pinRequested = false;
                await this.setIncluding(false);
                await this.setMessage('Inclusion failed: reported by Z-Wave JS');
                break;
            case 'inclusion aborted':
                this.ownInclusion = false;
                this.pinRequested = false;
                await this.setMessage('Inclusion aborted');
                break;
            case 'grant security classes':
                if (!this.ownInclusion) {
                    this.adapter.log.info('Security classes requested for an inclusion this adapter did not start: not answered');
                    break;
                }
                await this.grantSecurityClasses(event.requested);
                break;
            case 'validate dsk and enter pin':
                if (!this.ownInclusion) {
                    this.adapter.log.info('PIN requested for an inclusion this adapter did not start: not answered');
                    break;
                }
                this.pinRequested = true;
                await this.status.update({ step: 'pin', dsk: event.dsk || '' });
                await this.setMessage(`PIN required: enter the 5 digits missing from DSK _____${event.dsk || ''}`);
                break;
            case 'node added':
                await this.onNodeAdded(event);
                break;
            case 'interview started':
            case 'interview completed':
            case 'interview failed':
                await this.onInterview(event);
                break;
            default:
                break;
        }
        await this.status.onEvent(event);
    }

    /**
     * Wertet ein Ergebnis (type "result") aus, wenn es zu einer eigenen Anfrage gehört.
     *
     * @param {object} message Die Ergebnis-Nachricht von Z-Wave JS
     * @returns {Promise<boolean>} true, wenn das Ergebnis zu einer eigenen Anfrage gehörte
     */
    async onResult(message) {
        const kind = message && message.messageId ? this.pending.get(message.messageId) : undefined;
        if (!kind) {
            return false;
        }
        this.pending.delete(message.messageId);
        const ok = message.success === true;
        const reason = ok ? '' : message.zwaveErrorMessage || message.message || message.errorCode || 'unknown error';
        const done = ok && !!message.result && message.result.success === true;

        switch (kind) {
            case 'begin':
                if (done) {
                    await this.setIncluding(true, true);
                } else {
                    if (this.open === true && this.deadline > 0) {
                        // das während der Anfrage gemeldete Anlernen kam nicht vom Adapter: nicht als eigenes führen
                        this.ownInclusion = false;
                        this.stopCountdown();
                        await this.adapter.setStateChangedAsync('info.inclusion_timeout', 0, true);
                        await this.status.update({ endsAt: 0 });
                    }
                    // auch die beim Senden vorgemerkte Frist endet
                    await this.setDeadline(0);
                    await this.onStartFailed(
                        ok || message.errorCode === 'inclusion_already_in_progress' ? 'busy' : 'error',
                        ok ? 'Z-Wave JS did not start inclusion (controller busy)' : reason,
                    );
                }
                break;
            case 'stop':
            case 'stop-retry':
                if (ok) {
                    // false heißt: es lief kein Anlernen (mehr)
                    await this.setIncluding(false);
                    if (this.status.value.step === 'open') {
                        await this.status.closed();
                    }
                } else if (kind === 'stop-retry' && this.stopRefused) {
                    // ein weiterer Versuch nach der Frist: der Grund wurde schon gemeldet
                    this.adapter.log.debug(`Inclusion stop refused again: ${reason}`);
                } else {
                    if (kind === 'stop-retry') {
                        this.stopRefused = true;
                    } else if (this.status.endCause === 'stopped') {
                        // das Anlernen läuft weiter und endet später aus einem anderen Grund
                        this.status.endCause = '';
                    }
                    await this.onRequestFailed(reason);
                }
                break;
            default:
                // grant, pin
                if (!ok) {
                    await this.setMessage(`Inclusion failed: ${reason}`);
                }
                break;
        }
        return true;
    }

    /**
     * Ein Schreiben (ack=false) auf info.inclusion: true öffnet, false schließt das Anlernen.
     *
     * @param {ioBroker.StateValue} val Gewünschter Zustand
     */
    async onInclusionWrite(val) {
        const open = val === true || val === 'true' || val === 1;
        if (open) {
            if (this.open === true) {
                // läuft schon (auch wenn es außerhalb des Adapters geöffnet wurde)
                await this.adapter.setStateAsync('info.inclusion', true, true);
                return;
            }
            if (this.hasPending('begin')) {
                return;
            }
            await this.status.starting();
            const allowed = await this.adapter.getStateAsync('info.sendMessageAllowed');
            if (!allowed || allowed.val !== true) {
                await this.onStartFailed(
                    'sending_off',
                    'sending to Z-Wave JS is switched off (info.sendMessageAllowed)',
                );
                return;
            }
            if (this.adapter.removalController && this.adapter.removalController.active) {
                await this.onStartFailed('busy', 'a device is being removed');
                return;
            }
            // Frist schon vor dem Senden vormerken: endet der Prozess vor der Antwort, beendet der nächste Start
            // ein noch offenes Anlernen. Die bisherige Frist (eigenes Anlernen vor einem Verbindungsverlust)
            // bleibt erhalten, wenn nicht gesendet werden kann.
            const kept = this.deadline;
            await this.setDeadline(this.now() + INCLUSION_TIME * 1000);
            const chosen = await this.adapter.getStateAsync('info.inclusion_security');
            if (chosen && Object.hasOwn(INCLUSION_STRATEGIES, String(chosen.val))) {
                this.security = String(chosen.val);
            }
            if (
                !this.send('begin', 'controller.begin_inclusion', {
                    options: { strategy: INCLUSION_STRATEGIES[this.security] },
                })
            ) {
                await this.setDeadline(kept);
                await this.onStartFailed('not_connected', 'no connection to Z-Wave JS');
            }
            return;
        }

        if (this.open !== true && !this.hasPending('begin')) {
            await this.adapter.setStateAsync('info.inclusion', false, true);
            return;
        }
        // Schließen wird nie durch info.sendMessageAllowed blockiert
        if (!this.send('stop', 'controller.stop_inclusion')) {
            await this.onRequestFailed('no connection to Z-Wave JS');
            return;
        }
        this.status.endCause = this.status.endCause || 'stopped';
    }

    /**
     * Ein Schreiben (ack=false) auf info.inclusion_security: die Verschlüsselung für das nächste Anlernen.
     * Ein unbekannter Wert und eine Änderung, während ein Anlernen offen ist oder startet, werden nicht
     * übernommen: die bisherige Auswahl wird zurückgeschrieben.
     *
     * @param {ioBroker.StateValue} val default, s2, s0 oder insecure
     */
    async onSecurityWrite(val) {
        let rejected = '';
        if (this.open === true || this.hasPending('begin')) {
            rejected = 'Security not changed: inclusion is already open';
        } else if (!Object.hasOwn(INCLUSION_STRATEGIES, String(val))) {
            rejected = `Security rejected: ${Object.keys(INCLUSION_STRATEGIES).join(', ')} required`;
        } else {
            this.security = String(val);
        }
        await this.adapter.setStateAsync('info.inclusion_security', this.security, true);
        if (rejected) {
            await this.setMessage(rejected);
        }
    }

    /**
     * Ein Schreiben (ack=false) auf info.inclusion_pin: die 5-stellige PIN für S2.
     * Die PIN bleibt nicht im State stehen.
     *
     * @param {ioBroker.StateValue} val Die PIN
     */
    async onPinWrite(val) {
        const pin = val === null || val === undefined ? '' : String(val).trim();
        await this.adapter.setStateAsync('info.inclusion_pin', '', true);
        if (pin === '') {
            return;
        }
        if (!this.pinRequested) {
            await this.setMessage('PIN rejected: no PIN requested');
            return;
        }
        if (!/^\d{5}$/.test(pin)) {
            await this.setMessage('PIN rejected: 5 digits required');
            return;
        }
        if (!this.send('pin', 'controller.validate_dsk_and_enter_pin', { pin })) {
            await this.setMessage('Inclusion failed: no connection to Z-Wave JS');
            return;
        }
        this.pinRequested = false;
        await this.status.update({ step: 'securing', dsk: '' });
        await this.setMessage('PIN sent');
    }

    /**
     * Z-Wave JS ist nicht (mehr) erreichbar oder der Adapter startet bzw. stoppt: Der Schalter steht auf
     * false und der Zustand gilt als unbekannt, bis Z-Wave JS mit start_listening den echten Zustand liefert.
     * Die eigene Frist (deadline) bleibt stehen, damit ein danach noch offenes Anlernen beendet wird.
     * Eine PIN, die noch in info.inclusion_pin steht (z.B. nach einem Absturz), wird gelöscht.
     * Eine Meldung gibt es nur, wenn das Anlernen bis dahin offen war.
     * Läuft im selben Mutex wie messageParse (siehe closeInclusion in main.js).
     *
     * @param {string} reason Grund, z.B. "connection to Z-Wave JS lost"
     */
    async close(reason) {
        this.connected = false;
        const starting = this.hasPending('begin') ? this.security : '';
        this.pending.clear();
        this.pinRequested = false;
        this.ownInclusion = false;
        this.lastStopTry = 0;
        this.stopRefused = false;
        this.joinedNodes.clear();
        this.stopCountdown();
        const pin = await this.adapter.getStateAsync('info.inclusion_pin');
        if (!pin || pin.val !== '' || pin.ack !== true) {
            await this.adapter.setStateAsync('info.inclusion_pin', '', true);
        }
        const state = await this.adapter.getStateAsync('info.inclusion');
        const wasOpen = this.open === true || !!(state && state.val === true);
        this.open = false;
        if (!state || state.val !== false || state.ack !== true) {
            await this.adapter.setStateAsync('info.inclusion', false, true);
        }
        await this.adapter.setStateChangedAsync('info.inclusion_timeout', 0, true);
        await this.status.disconnected(starting);
        await this.resetSecurity();
        if (wasOpen) {
            await this.setMessage(`Inclusion state unknown: ${reason}`);
        }
    }

    /**
     * Beim Adapterstart (vor close): übernimmt die Frist eines Anlernens, das der Adapter im letzten Lauf
     * geöffnet und nicht mehr geschlossen gesehen hat. Meldet Z-Wave JS es danach noch offen, beendet er es.
     */
    async restoreDeadline() {
        const state = await this.adapter.getStateAsync('info.inclusion_deadline');
        if (state && typeof state.val === 'number' && state.val > 0) {
            this.deadline = state.val;
        }
    }

    /**
     * Beim Entladen des Adapters: ein selbst geöffnetes Anlernen bei Z-Wave JS beenden
     * (sonst bliebe das Netz ohne Countdown offen). Ohne Verbindung geschieht nichts.
     */
    stopOnUnload() {
        if (this.open === true && this.deadline > 0) {
            this.send('stop', 'controller.stop_inclusion');
        }
    }

    /**
     * Übernimmt den von Z-Wave JS gemeldeten Zustand in Schalter, Countdown und Meldung.
     *
     * @param {boolean} open  true, wenn Z-Wave JS neue Geräte annimmt
     * @param {boolean} [own] true, wenn das Anlernen in dieser Verbindung vom Adapter angefragt wurde
     *                        (dann mit Countdown)
     */
    async setIncluding(open, own = this.hasPending('begin')) {
        const wasOpen = this.open === true;
        this.open = open;
        await this.adapter.setStateChangedAsync('info.inclusion', open, true);

        if (open) {
            if (wasOpen) {
                return;
            }
            // eigene Frist aus der Zeit vor einem Verbindungsverlust oder Neustart
            const leftover = !own && this.deadline > 0;
            this.ownInclusion = own;
            if (own && !this.unloaded) {
                await this.setDeadline(this.now() + INCLUSION_TIME * 1000);
                this.startCountdown();
                await this.status.opened(this.deadline, this.security);
                await this.adapter.setStateChangedAsync('info.inclusion_timeout', INCLUSION_TIME, true);
                await this.setMessage(`Inclusion open for ${INCLUSION_TIME} seconds`);
            } else if (leftover && !this.unloaded) {
                // Schlüssel- und PIN-Fragen gingen an die alte Verbindung: sofort beenden, Versuche wie nach der Frist
                await this.setDeadline(Math.min(this.deadline, this.now()));
                this.startCountdown();
                await this.status.opened(0);
                this.status.endCause = 'disconnected';
                await this.setMessage('Inclusion still open after a reconnect or restart: closing it');
                await this.countdownTick();
            } else {
                // von einem anderen Client geöffnet: dessen Auswahl kommt mit "inclusion started"
                await this.status.opened(0, 'default');
                await this.adapter.setStateChangedAsync('info.inclusion_timeout', 0, true);
                await this.setMessage('Inclusion open');
            }
            return;
        }

        this.stopCountdown();
        await this.setDeadline(0);
        this.lastStopTry = 0;
        this.stopRefused = false;
        await this.adapter.setStateChangedAsync('info.inclusion_timeout', 0, true);
        if (wasOpen) {
            await this.resetSecurity();
            await this.setMessage('Inclusion closed');
        }
    }

    /**
     * Gewährt die vom Gerät angefragten Sicherheitsklassen (wie die Voreinstellung in Z-Wave JS UI).
     *
     * @param {{securityClasses?: number[]}} requested Die Anfrage aus "grant security classes"
     */
    async grantSecurityClasses(requested) {
        const securityClasses = requested && Array.isArray(requested.securityClasses) ? requested.securityClasses : [];
        const sent = this.send('grant', 'controller.grant_security_classes', {
            inclusionGrant: { securityClasses, clientSideAuth: false },
        });
        if (!sent) {
            await this.setMessage('Inclusion failed: no connection to Z-Wave JS');
            return;
        }
        const names = securityClasses.map(c => SECURITY_CLASS_NAMES[c] || String(c));
        await this.setMessage(`Security classes granted: ${names.length ? names.join(', ') : 'none'}`);
    }

    /**
     * Meldet einen neu beigetretenen Knoten. Seine Objekte legt das "ready"-Event nach dem Interview an.
     *
     * @param {{node?: {nodeId?: number}, result?: {lowSecurity?: boolean}}} event Das Event "node added"
     */
    async onNodeAdded(event) {
        const nodeId = event.node ? event.node.nodeId : undefined;
        if (typeof nodeId !== 'number') {
            return;
        }
        this.pinRequested = false;
        this.ownInclusion = false;
        this.joinedNodes.add(nodeId);
        const lowSecurity = !!(event.result && event.result.lowSecurity);
        await this.setMessage(
            `Device ${utils.formatNodeId(nodeId)} joined${lowSecurity ? ', but security bootstrapping failed' : ''}`,
        );
    }

    /**
     * Meldet das Interview von Knoten, die in dieser Verbindung beigetreten sind.
     *
     * @param {{event: string, nodeId?: number, args?: {isFinal?: boolean}}} event Das Interview-Event
     */
    async onInterview(event) {
        if (typeof event.nodeId !== 'number' || !this.joinedNodes.has(event.nodeId)) {
            return;
        }
        const node = utils.formatNodeId(event.nodeId);
        if (event.event === 'interview started') {
            await this.setMessage(`Interview started: ${node}`);
        } else if (event.event === 'interview completed') {
            this.joinedNodes.delete(event.nodeId);
            await this.setMessage(`Interview completed: ${node}`);
        } else if (!(event.args && event.args.isFinal === false)) {
            // ein nicht endgültiger Fehlschlag wird von Z-Wave JS wiederholt
            await this.setMessage(`Interview failed: ${node}`);
        }
    }

    /**
     * Die Anfrage zum Öffnen/Schließen kam nicht bei Z-Wave JS an oder wurde abgelehnt:
     * Schalter auf den letzten von Z-Wave JS gemeldeten Zustand zurücksetzen (ack) und den Grund melden.
     *
     * @param {string} reason Grund, z.B. "no connection to Z-Wave JS"
     */
    async onRequestFailed(reason) {
        await this.adapter.setStateAsync('info.inclusion', this.open === true, true);
        await this.setMessage(`Inclusion failed: ${reason}`);
    }

    /**
     * Das Öffnen ist gescheitert: wie onRequestFailed, dazu der Grund als fester Wert in info.inclusion_state.
     *
     * @param {string} endReason busy, sending_off, not_connected oder error
     * @param {string} reason    Grund für info.inclusion_message
     */
    async onStartFailed(endReason, reason) {
        await this.status.refused(endReason);
        await this.resetSecurity();
        await this.onRequestFailed(reason);
    }

    /** Die Auswahl in info.inclusion_security gilt nur für ein Anlernen. */
    async resetSecurity() {
        this.security = 'default';
        await this.adapter.setStateChangedAsync('info.inclusion_security', 'default', true);
    }

    /**
     * Sendet einen Befehl an Z-Wave JS, aber nur über eine offene Verbindung
     * (nie in den Puffer des WebsocketControllers, der erst nach dem Wiederverbinden sendet).
     *
     * @param {string} kind    Art der Anfrage (begin, stop, stop-retry, grant, pin)
     * @param {string} command Der Befehl, z.B. "controller.begin_inclusion"
     * @param {object} [args]  Weitere Felder des Befehls
     * @returns {boolean} true, wenn gesendet
     */
    send(kind, command, args = {}) {
        const ws = this.adapter.websocketController;
        if (!this.connected || !ws || !ws.isConnected()) {
            return false;
        }
        const messageId = utils.genMessageId();
        this.pending.set(messageId, kind);
        ws.send(JSON.stringify({ messageId, command, ...args }));
        return true;
    }

    /**
     * @param {string} kind Art der Anfrage
     * @returns {boolean} true, wenn eine Anfrage dieser Art noch auf ihr Ergebnis wartet
     */
    hasPending(kind) {
        for (const value of this.pending.values()) {
            if (value === kind) {
                return true;
            }
        }
        return false;
    }

    /**
     * Setzt die eigene Frist und schreibt sie nach info.inclusion_deadline (überdauert einen Neustart).
     *
     * @param {number} deadline Zeitpunkt in ms; 0 = kein eigenes Anlernen
     */
    async setDeadline(deadline) {
        this.deadline = deadline;
        await this.adapter.setStateChangedAsync('info.inclusion_deadline', deadline, true);
    }

    /** @returns {number} Restsekunden bis zur eigenen Frist (0 = abgelaufen) */
    remainingSeconds() {
        return Math.max(0, Math.ceil((this.deadline - this.now()) / 1000));
    }

    /**
     * Schreibt die Restsekunden; bei 0 beendet der Adapter das Anlernen. Der Countdown läuft weiter,
     * bis Z-Wave JS das Anlernen als geschlossen meldet: das Beenden wird alle STOP_RETRY_TIME Sekunden
     * wiederholt (abgelehnt, nicht gesendet oder ohne Antwort).
     */
    async countdownTick() {
        const remaining = this.remainingSeconds();
        if (remaining === 0 && this.open === true) {
            const now = this.now();
            if (this.lastStopTry === 0 || now - this.lastStopTry >= STOP_RETRY_TIME * 1000) {
                this.lastStopTry = now;
                if (this.send('stop-retry', 'controller.stop_inclusion')) {
                    this.status.endCause = this.status.endCause || 'timeout';
                }
            }
        }
        await this.adapter.setStateChangedAsync('info.inclusion_timeout', remaining, true);
    }

    /** Startet den Sekunden-Countdown (falls nicht schon aktiv und der Adapter nicht entladen wird). */
    startCountdown() {
        if (this.countdownTimer || this.unloaded) {
            return;
        }
        this.countdownTimer = setInterval(() => {
            this.countdownTick().catch(e => this.adapter.log.error(`inclusion countdown: ${e.message || e}`));
        }, 1000);
    }

    /** Stoppt den Sekunden-Countdown. */
    stopCountdown() {
        if (this.countdownTimer) {
            clearInterval(this.countdownTimer);
            this.countdownTimer = null;
        }
    }

    /**
     * Schreibt eine Meldung in info.inclusion_message und ins Log.
     *
     * @param {string} message Die Meldung
     */
    async setMessage(message) {
        this.adapter.log.info(message);
        await this.adapter.setStateAsync('info.inclusion_message', message, true);
    }

    /**
     * Stoppt alle Timer (beim Entladen des Adapters). Danach startet auch ein noch in der
     * messageParse-Warteschlange stehendes Event keinen neuen Countdown mehr.
     */
    allTimerClear() {
        this.unloaded = true;
        this.stopCountdown();
    }
}

module.exports = {
    InclusionController,
    INCLUSION_TIME,
    STOP_RETRY_TIME,
};
