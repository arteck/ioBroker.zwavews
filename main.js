'use strict';

const core = require('@iobroker/adapter-core');
const utils = require('./lib/utils');
const constant = require('./lib/constants');
const dmZwave = require('./lib/devicemgmt.js');

const {adapterInfo} = require('./lib/messages');
const {StatesController} = require('./lib/statesController');
const {WebsocketController} = require('./lib/websocketController');
const {Helper} = require('./lib/helper');
const {InclusionController} = require('./lib/inclusionController');
const {RemovalController, RemovalRequest} = require('./lib/removalController');

const VALUE_METADATA_FIELDS = [
    'type', 'readable', 'writeable', 'unit', 'min', 'max', 'default', 'label',
    'description', 'states', 'stateful', 'stateless', 'list', 'step', 'ccSpecific',
];

class zwavews extends core.Adapter {
    constructor(options) {
        super({
            ...options,
            name: 'zwavews',
        });

        // Instanz-State statt Modul-globale Variablen
        this.deviceCache = {};
        this.websocketController = null;
        this.statesController = null;
        this.helper = null;
        this.messageParseMutex = Promise.resolve();
        this.parseOptions = {write: false};
        this.startListening = false;
        this.allNodesCreated = false;
        this.nodeCache = {};
        this.typeDetectionTimers = {};
        this.inclusionController = null;
        this.removalController = null;

        this.on('ready', () => {
            this.onReady().catch((e) => this.log.error(`onReady error: ${e}`));
        });
        this.on('stateChange', (id, state) => {
            this.onStateChange(id, state).catch((e) => this.log.error(`onStateChange error: ${e}`));
        });
        this.on('message', (obj) => {
            this.onMessage(obj).catch((e) => this.log.error(`onMessage error: ${e}`));
        });
        this.on('unload', this.onUnload.bind(this));

    }

    async onReady() {
        this.statesController = new StatesController(this);

        adapterInfo(this.config, this.log);

        this.setStateChanged('info.connection', false, true);
        await this.statesController.setAllAvailableToFalse();

        this.helper = new Helper(this, this.deviceCache);
        this.deviceManagement = new dmZwave(this);

        this.inclusionController = new InclusionController(this);
        // Frist eines im letzten Lauf selbst geöffneten Anlernens: ist es noch offen, wird es beendet
        await this.inclusionController.restoreDeadline();
        await this.inclusionController.status.restore();
        // Ein beim letzten Lauf offenes Anlernen gilt bis zum Startzustand von Z-Wave JS als geschlossen
        await this.closeInclusion('adapter restarted');
        this.removalController = new RemovalController(this);
        await this.removalController.restore();
        await this.closeRemoval();
        this.subscribeStates('info.inclusion');
        this.subscribeStates('info.inclusion_pin');
        this.subscribeStates('info.inclusion_security');

        if (this.config.wsOnStart) {
            this.setStateChanged('info.sendMessageAllowed', true, true);
        }

        this.setStateChanged('info.debugmessages', '', true);

        if (this.config.connectionType === 'ws') {
            if (!this.config.wsServerIP) {
                this.log.warn('Please configure the Websocket connection!');
                return;
            }

            this.startWebsocket();
        }
    }


    async onMessage(obj) {
        if (!obj || !obj.command) {
            return;
        }

        if (obj.command === 'startRemoval' || obj.command === 'stopRemoval') {
            const removal = this.removalController;
            const request = new RemovalRequest(answer => {
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, answer, obj.callback);
                }
            });
            if (!removal) {
                request.reply('not_connected');
                return;
            }
            await this.removalRun(() =>
                obj.command === 'startRemoval' ? removal.start(obj.message, request) : removal.stop(request),
            );
            return;
        }

        if (obj.command === 'reInterviewNode') {
            try {
                const nodeId = obj.message?.nodeId;
                if (!nodeId) {
                    this.log.error('reInterviewNode: No nodeId provided');
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, {error: 'No nodeId provided'}, obj.callback);
                    }
                    return;
                }
                this.log.info(`reInterviewNode: Re-interviewing node ${nodeId}...`);

                const message = {
                    messageId: utils.genMessageId(),
                    command: 'node.refresh_info',
                    nodeId,
                };

                const sendMessageAllowed = await this.getStateAsync('info.sendMessageAllowed');
                if (sendMessageAllowed && sendMessageAllowed.val === true) {
                    if (this.websocketController) {
                        this.websocketController.send(JSON.stringify(message));
                        this.log.info(`reInterviewNode: Re-interview command sent for node ${nodeId}`);
                        if (obj.callback) {
                            this.sendTo(obj.from, obj.command, {result: `Re-interview started for node ${nodeId}`}, obj.callback);
                        }
                    } else {
                        this.log.error('reInterviewNode: WebSocket controller not available');
                        if (obj.callback) {
                            this.sendTo(obj.from, obj.command, {error: 'WebSocket controller not available'}, obj.callback);
                        }
                    }
                } else {
                    this.log.warn('reInterviewNode: Send message is not allowed (info.sendMessageAllowed is false)');
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, {error: 'Send message is not allowed'}, obj.callback);
                    }
                }
            } catch (e) {
                this.log.error(`reInterviewNode: Error: ${e.message}`);
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, {error: e.message}, obj.callback);
                }
            }
        }

        if (obj.command === 'deleteNullStates') {
            try {
                const allStates = await this.getStatesAsync('*');
                const allObjects = await this.getAdapterObjectsAsync();
                const deletedList = [];
                const errorList = [];
                let delObj = false;
                for (const [id, state] of Object.entries(allStates)) {
                    delObj = false;
                    if (state) {
                        if (state.val === null) {
                            delObj = true;
                        }
                        if (state.val === '') {
                            delObj = true;
                        }

                        if (id.includes('zwavews.0.info')) {
                            delObj = false;
                        }

                        if (delObj) {
                            const objNow = allObjects[id];
                            try {
                                if (!objNow.common.write) {
                                    await this.delObjectAsync(id);
                                    deletedList.push(id);
                                }
                            } catch (e) {
                                errorList.push(id);
                            }
                        }
                    }
                }
                if (deletedList.length > 0) {
                    this.log.warn(`deleteNullStates: deleted ${deletedList.length} state(s):`);
                    for (const deletedId of deletedList) {
                        this.log.warn(`  - ${deletedId}`);
                    }
                }
                if (errorList.length > 0) {
                    this.log.warn(`deleteNullStates: failed to delete ${errorList.length} state(s):`);
                    for (const errId of errorList) {
                        this.log.warn(`  - ${errId}`);
                    }
                }
                const msg = `Deleted ${deletedList.length} null state(s)${errorList.length > 0 ? `, ${errorList.length} error(s)` : ''}.`;
                this.log.info(`deleteNullStates: ${msg}`);
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, {result: msg}, obj.callback);
                }
            } catch (e) {
                this.log.error(`deleteNullStates: Fehler: ${e.message}`);
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, {error: e.message}, obj.callback);
                }
            }
        }
    }

    startWebsocket() {
        this.websocketController = new WebsocketController(this);
        const wsClient = this.websocketController.initWsClient();

        if (!wsClient) {
            // initWsClient hat autoRestart() bereits getriggert – kein manueller Eingriff nötig.
            this.log.warn('<zwavews> initWsClient failed — auto-restart already scheduled.');
            return;
        }

        wsClient.on('open', () => {
            this.log.info('Connect to zwave-js-ui over websocket connection.');
            this.startListening = true;
            this.websocketController.send(JSON.stringify({
                command: 'initialize',
                messageId: 'api-schema',
                schemaVersion: constant.api_schema,
            }));
            this.websocketController.send(JSON.stringify({command: 'start_listening'}));
        });

        wsClient.on('message', (message) => {
            this.messageParse(message);
        });

        wsClient.on('close', async () => {
            this.setStateChanged('info.connection', false, true);
            await this.closeInclusion('connection to Z-Wave JS lost');
            await this.closeRemoval();
            await this.statesController.setAllAvailableToFalse();
            this.startListening = false;
            this.allNodesCreated = false;
            for (const timer of Object.values(this.typeDetectionTimers)) {
                clearTimeout(timer);
            }
            this.typeDetectionTimers = {};
            Object.keys(this.deviceCache).forEach(k => delete this.deviceCache[k]);
            Object.keys(this.nodeCache).forEach(k => delete this.nodeCache[k]);
            this.log.info('Websocket connection closed. Attempting to reconnect...');
        });
    }

    async messageParse(message) {
        let release;
        const lock = new Promise((resolve) => (release = resolve));
        const prev = this.messageParseMutex;
        this.messageParseMutex = lock;
        await prev;

        try {
            const eventMessage = await this.getStateAsync('info.eventMessage');
            let messageObj = JSON.parse(message);

            const debugDevicesState = await this.getStateAsync('info.debugId');

            this.log.debug(`--->>> fromZ2W_RAW_1 -> ${JSON.stringify(messageObj)}`);

            const type = messageObj?.type;

            if (this.config.connectionType === 'ws') {
                switch (type) {
                    case 'version': {
                        this.setStateChanged('info.connection', true, true);
                        this.setStateChanged('info.zwave_gateway_version', messageObj.driverVersion, true);
                        this.setStateChanged('info.zwave_gateway_status', 'online', true);
                        break;
                    }
                    case 'result': {
                        // Ergebnisse der eigenen Anlern-Befehle (begin/stop inclusion, grant, PIN)
                        if (this.inclusionController && await this.inclusionController.onResult(messageObj)) {
                            break;
                        }

                        if (this.removalController && await this.removalController.onResult(messageObj)) {
                            break;
                        }

                        if (messageObj.result?.success === true) {
                            this.setStateChanged('info.debugmessages', JSON.stringify(messageObj), true);
                            break;
                        }

                        if (this.allNodesCreated) {
                            break;
                        }

                        if (!messageObj.result?.state || !Array.isArray(messageObj.result.state.nodes)) {
                            if (messageObj.messageId !== 'api-schema') {
                                this.log.warn('<zwavews> Invalid result.state structure received, skipping.');
                            } else {
                                this.log.info(`Set API-Schema to ${constant.api_schema}`);
                            }
                            break;
                        }

                        if (this.inclusionController) {
                            await this.inclusionController.onStartState(messageObj.result.state);
                        }
                        if (this.removalController) {
                            await this.removalController.onStartState(messageObj.result.state);
                        }

                        const {nodes: allNodes} = messageObj.result.state;

                        for (const nodeData of allNodes) {
                            const nodeId = utils.formatNodeId(nodeData.nodeId);

                            if (debugDevicesState?.val && String(debugDevicesState.val).includes(nodeId)) {
                                this.log.warn(`--->>> fromZ2W_RAW_2-> ${JSON.stringify(nodeData)}`);
                            }

                            if (!this.nodeCache[nodeId]) {
                                if (this.config.showNodeInfoMessage) {
                                    this.log.info(`Node Info Update for ${nodeId}`);
                                }
                            }
                            this.nodeCache[nodeId] = {nodeData};
                            await this.helper.createNode(nodeId, nodeData);
                            if (nodeData.ready === true) {
                                await this.inclusionNodeReady(nodeData);
                            }
                        }

                        this.allNodesCreated = true;

                        if (this.config.showNodeInfoMessage) {
                            this.log.info('all Nodes are ready');
                        }
                        if (this.startListening) {
                            this.websocketController.send(JSON.stringify({command: 'start_listening'}));
                            this.startListening = false;
                        }
                        break;
                    }
                    case 'event': {
                        if (eventMessage?.val) {
                            this.log.error(`--->>> fromZ2W ->  manual event Message added`);
                            messageObj.event = JSON.parse(eventMessage.val);
                            messageObj.event = messageObj.event.event;
                        }

                        const eventTyp = messageObj.event;
                        const nodeId = eventTyp.nodeId; // undefined für Controller/Driver-Events
                        // Zentral berechnet – nodeId kann bei Controller/Driver-Events undefined sein
                        const formattedNodeId = nodeId != null ? String(utils.formatNodeId(nodeId)) : null;

                        await this.inclusionEvent(eventTyp);
                        await this.removalEvent(eventTyp);

                        switch (eventTyp.event) {
                            case 'value updated':
                            case 'value added':
                            case 'value notification': {
                                const nodeArg = eventTyp.args;

                                if (debugDevicesState?.val && String(debugDevicesState.val).includes(formattedNodeId)) {
                                    this.log.warn(`--->>> fromZ2W_RAW_3-> ${JSON.stringify(eventTyp)}`);
                                }

                                const {path: parsePath, skip, updateDevice} =
                                    utils.buildValueEventPath(formattedNodeId, nodeArg, constant);

                                if (skip) {
                                    // z.B. Meter mit UNKNOWN propertyKeyName
                                    this.log.warn(`<zwavews> Node ${nodeId}: Unknown propertyKeyName "${nodeArg.propertyKeyName}" for ${nodeArg.commandClassName}.${nodeArg.propertyName}`);
                                    if (eventTyp.event === 'value added') {
                                        this.scheduleTypeDetection(formattedNodeId, eventTyp.event, nodeArg);
                                    }
                                    break;
                                }

                                if (updateDevice) {
                                    // CC 119 name → zusätzlich Gerätenamen aktualisieren
                                    await this.helper.updateDevice(formattedNodeId, nodeArg);
                                }

                                this.log.debug(`${parsePath} ->> ${nodeArg.newValue}`);

                                const change = eventTyp.event === 'value notification';
                                if (eventTyp.event === 'value added' && formattedNodeId !== null && this.helper &&
                                    this.nodeCache[formattedNodeId]?.nodeData) {
                                    try {
                                        await this.helper.createDetectionValue(
                                            formattedNodeId, this.nodeCache[formattedNodeId].nodeData, nodeArg,
                                        );
                                    } catch (error) {
                                        await this.extendObjectAsync(formattedNodeId, {
                                            native: { typeDetectorStatus: 'error' },
                                        });
                                        throw error;
                                    }
                                }
                                await this.helper.parse(parsePath, nodeArg.newValue, this.parseOptions, change);
                                if (eventTyp.event === 'value added') {
                                    this.scheduleTypeDetection(formattedNodeId, eventTyp.event, eventTyp.args);
                                }

                                break;
                            }

                            case 'notification': {
                                const parsePath = `${formattedNodeId}.Notification`;

                                let notifMessage = {};

                                if (eventTyp?.args) {
                                    notifMessage = eventTyp.args;
                                } else {
                                    // Fallback: ws-server sendet immer args, dies dient als Sicherheitsnetz
                                    this.log.debug(`<zwavews> notification without args, using fallback for node ${formattedNodeId}`);
                                    notifMessage = {
                                        name: eventTyp.notificationLabel,
                                        parameters: eventTyp.parameters
                                    };
                                }

                                await this.helper.parse(parsePath, notifMessage, this.parseOptions, true);

                                if (debugDevicesState?.val && String(debugDevicesState.val).includes(formattedNodeId)) {
                                    this.log.warn(`--->>> fromZ2W_RAW_notification-> ${JSON.stringify(eventTyp)}`);
                                }
                                break;
                            }

                            case 'firmware update progress': {
                                const total = Number(eventTyp.totalFragments) || 0;
                                const sent = Number(eventTyp.sentFragments) || 0;
                                const progress = total > 0 ? Math.min(100, Math.max(0, (sent / total) * 100)) : 0;
                                this.log.info(
                                    `Firmware update progress for ${formattedNodeId} ->> ` +
                                    `send Fragments ${sent} -- total ${total} (${progress.toFixed(1)}%)`,
                                );
                                break;
                            }

                            case 'firmware update finished': {
                                this.log.info(`${formattedNodeId} --> ${eventTyp.event}`);
                                break;
                            }

                            case 'ready':
                            case 'sleep':
                            case 'wake up':
                            case 'alive':
                            case 'dead': {
                                if (eventTyp.event === 'ready' && eventTyp.nodeState && nodeId) {
                                    this.nodeCache[formattedNodeId] = {nodeData: eventTyp.nodeState};
                                    await this.helper.createNode(nodeId, eventTyp.nodeState);
                                    await this.inclusionNodeReady({...eventTyp.nodeState, nodeId});
                                    break;
                                }

                                await this.helper.parse(`${formattedNodeId}.status`, eventTyp.event.toLowerCase(), this.parseOptions);

                                if (eventTyp.event === 'dead') {
                                    await this.helper.parse(`${formattedNodeId}.ready`, false, this.parseOptions);
                                } else {
                                    await this.helper.parse(`${formattedNodeId}.ready`, true, this.parseOptions);
                                }

                                if (this.config.wakeUpInfo) {
                                    this.log.info(`${formattedNodeId} --> ${eventTyp.event}`);
                                }
                                break;
                            }

                            case 'node removed': {
                                // Controller-Event (kein nodeId) – node: NodeState, reason: RemoveNodeReason
                                const removedNodeId = eventTyp.node?.nodeId;
                                // ersetzt: unter derselben Nummer meldet sich gleich das neue Gerät
                                const replaced = constant.nodeReplacedReasons.includes(eventTyp.reason);
                                // das Gerät, das der Adapter gerade entfernt, löscht der RemovalController
                                if (removedNodeId != null && !replaced && !this.removalController?.isTarget(removedNodeId)) {
                                    await this.markNodeRemoved(removedNodeId);
                                }
                                break;
                            }

                            case 'interview started':
                            case 'interview stage completed':
                            case 'interview failed':
                            case 'interview completed':
                                this.log.info(`${formattedNodeId} --> ${eventTyp.event}`);
                                break;

                            // ── Neue Event-Handler ──

                            case 'node added': {
                                // Controller-Event (kein nodeId) – node: NodeState, result: {lowSecurity}
                                // Die Objekte legt das "ready"-Event nach dem Interview mit Namen und Werten an.
                                const addedNodeId = eventTyp.node?.nodeId;
                                if (addedNodeId != null) {
                                    this.log.info(`<zwavews> Node ${utils.formatNodeId(addedNodeId)} added`);
                                    await this.dropMarkedNode(addedNodeId);
                                }
                                break;
                            }

                            case 'interview progress':
                                // Node-Event – args: [zwaveNode, {progress, stage}]
                                if (eventTyp.args && eventTyp.args.length >= 2) {
                                    const progress = eventTyp.args[1];
                                    if (progress && typeof progress.progress === 'number') {
                                        this.log.info(`<zwavews> Node ${formattedNodeId} interview progress: ${progress.progress}% (${progress.stage || 'unknown'})`);
                                    }
                                }
                                break;

                            case 'value removed': {
                                const valueArgs = Array.isArray(eventTyp.args)
                                    ? eventTyp.args.find(arg => arg && Number.isInteger(arg.commandClass) && arg.property !== undefined)
                                    : eventTyp.args;
                                if (valueArgs && formattedNodeId !== null && this.helper && this.statesController) {
                                    const detectionPaths = await this.helper.findDetectionValuePaths(formattedNodeId, valueArgs);
                                    if (detectionPaths) {
                                        if (detectionPaths.length === 1) {
                                            const path = detectionPaths[0];
                                            this.log.info(`<zwavews> Node ${formattedNodeId} value removed: ${path}`);
                                            await this.statesController.deleteState(path);
                                            delete this.helper.alreadyCreatedObjects[path];
                                        } else {
                                            this.log.warn(`<zwavews> Node ${formattedNodeId}: cannot uniquely identify removed value`);
                                            if (this.nodeCache[formattedNodeId]) {
                                                this.nodeCache[formattedNodeId].typeDetectionStale = true;
                                            }
                                        }
                                    } else if (valueArgs.property !== undefined &&
                                        (valueArgs.commandClassName || Number.isInteger(valueArgs.commandClass))) {
                                        const commandClassName = valueArgs.commandClassName || valueArgs.commandClass;
                                        let parsePath = `${formattedNodeId}.${commandClassName}.${valueArgs.property}`;
                                        if (valueArgs.propertyKey != null) {
                                            parsePath += `.${valueArgs.propertyKey}`;
                                        }
                                        this.log.info(`<zwavews> Node ${formattedNodeId} value removed: ${parsePath}`);
                                        await this.statesController.deleteState(parsePath);
                                    }
                                }
                                this.scheduleTypeDetection(formattedNodeId, 'value removed', eventTyp.args);
                                break;
                            }

                            case 'node found':
                                // Controller-Event (kein nodeId)
                                if (eventTyp.args && eventTyp.args.length > 0) {
                                    const foundNode = eventTyp.args[0];
                                    this.log.info(`<zwavews> Node found: ${foundNode?.id || 'unknown'}`);
                                }
                                break;

                            case 'user added':
                            case 'user modified':
                            case 'user deleted':
                            case 'credential added':
                            case 'credential modified':
                            case 'credential deleted':
                                // Node-Events – args: [zwaveNode, user|credential]
                                if (eventTyp.args && eventTyp.args.length >= 2) {
                                    const payload = eventTyp.args[1];
                                    this.log.info(`<zwavews> Node ${formattedNodeId} ${eventTyp.event}: ${JSON.stringify(payload)}`);
                                }
                                break;

                            case 'inclusion started':
                                // Controller-Event (kein nodeId)
                                this.log.info('<zwavews> Inclusion started');
                                this.setStateChanged('info.inclusion_status', 'started', true);
                                break;

                            case 'exclusion started':
                                // Controller-Event (kein nodeId)
                                this.log.info('<zwavews> Exclusion started');
                                this.setStateChanged('info.exclusion_status', 'started', true);
                                break;

                            case 'inclusion stopped':
                                // Controller-Event (kein nodeId)
                                this.log.info('<zwavews> Inclusion stopped');
                                this.setStateChanged('info.inclusion_status', 'stopped', true);
                                break;

                            case 'exclusion stopped':
                                // Controller-Event (kein nodeId)
                                this.log.info('<zwavews> Exclusion stopped');
                                this.setStateChanged('info.exclusion_status', 'stopped', true);
                                break;

                            case 'inclusion failed':
                                // Controller-Event (kein nodeId)
                                this.log.warn('<zwavews> Inclusion failed');
                                this.setStateChanged('info.inclusion_status', 'failed', true);
                                break;

                            case 'exclusion failed':
                                // Controller-Event (kein nodeId)
                                this.log.warn('<zwavews> Exclusion failed');
                                this.setStateChanged('info.exclusion_status', 'failed', true);
                                break;

                            case 'status changed':
                                // Controller-Event (kein nodeId) – args: [statusString]
                                if (eventTyp.args && eventTyp.args.length > 0) {
                                    const status = eventTyp.args[0];
                                    this.log.info(`<zwavews> Controller status changed: ${status}`);
                                    this.setStateChanged('info.controller_status', status, true);
                                }
                                break;

                            case 'driver error':
                                // Driver-Event (kein nodeId) – args: [error]
                                if (eventTyp.args && eventTyp.args.length > 0) {
                                    const error = eventTyp.args[0];
                                    this.log.error(`<zwavews> Driver error: ${error?.message || error}`);
                                }
                                break;

                            case 'driver ready':
                                // Driver-Event (kein nodeId)
                                this.log.info('<zwavews> Driver ready');
                                break;

                            case 'all nodes ready':
                                // Driver-Event (kein nodeId)
                                this.log.info('<zwavews> All nodes ready');
                                break;

                            case 'bootloader ready':
                                // Driver-Event (kein nodeId)
                                this.log.info('<zwavews> Bootloader ready - firmware update mode');
                                break;

                            case 'controller firmware update progress':
                                // Driver-Event (kein nodeId)
                                if (eventTyp.args && eventTyp.args.length > 0) {
                                    const fwProgress = eventTyp.args[0];
                                    this.log.info(`<zwavews> Controller firmware update progress: ${JSON.stringify(fwProgress)}`);
                                }
                                break;

                            case 'controller firmware update finished':
                                // Driver-Event (kein nodeId)
                                if (eventTyp.args && eventTyp.args.length > 0) {
                                    const fwResult = eventTyp.args[0];
                                    this.log.info(`<zwavews> Controller firmware update finished: ${JSON.stringify(fwResult)}`);
                                }
                                break;

                            case 'rebuild routes progress':
                                // Controller-Event (kein nodeId)
                                if (eventTyp.args && eventTyp.args.length > 0) {
                                    const routesProgress = eventTyp.args[0];
                                    this.log.info(`<zwavews> Rebuild routes progress: ${JSON.stringify(routesProgress)}`);
                                }
                                break;

                            case 'grant security classes':
                                // Controller-Event (kein nodeId) – requested: {securityClasses, clientSideAuth}
                                // Beantwortet vom InclusionController (inclusionEvent)
                                this.log.info(`<zwavews> Grant security classes requested: ${JSON.stringify(eventTyp.requested)}`);
                                break;

                            case 'validate dsk and enter pin':
                                // Controller-Event (kein nodeId) – dsk: DSK ohne die ersten 5 Ziffern (= PIN)
                                // Die PIN kommt über info.inclusion_pin (InclusionController)
                                this.log.info(`<zwavews> Validate DSK: _____${eventTyp.dsk}`);
                                break;

                            case 'inclusion state changed':
                                // Controller-Event (kein nodeId) – state: InclusionState (InclusionController)
                                this.log.debug(`<zwavews> Inclusion state changed: ${eventTyp.state}`);
                                break;

                            case 'inclusion aborted':
                                // Controller-Event (kein nodeId)
                                this.log.warn('<zwavews> Inclusion aborted');
                                this.setStateChanged('info.inclusion_status', 'aborted', true);
                                break;

                            case 'credential learn progress':
                                // Node-Event (Schema 48)
                                if (eventTyp.args && eventTyp.args.length >= 2) {
                                    const learnProgress = eventTyp.args[1];
                                    this.log.info(`<zwavews> Node ${formattedNodeId} credential learn progress: ${JSON.stringify(learnProgress)}`);
                                }
                                break;

                            case 'credential learn completed':
                                // Node-Event (Schema 48)
                                if (eventTyp.args && eventTyp.args.length >= 2) {
                                    const learnResult = eventTyp.args[1];
                                    this.log.info(`<zwavews> Node ${formattedNodeId} credential learn completed: ${JSON.stringify(learnResult)}`);
                                }
                                break;

                            case 'statistics updated':
                                // Node-Event (hat nodeId) – Controller-Event (kein nodeId) auch möglich
                                if (nodeId) {
                                    this.log.debug(`<zwavews> Node ${formattedNodeId}: statistics updated`);
                                } else {
                                    this.log.debug('<zwavews> Statistics updated');
                                }
                                break;

                            case 'metadata updated':
                                if (nodeId) {
                                    this.log.debug(`<zwavews> Node ${formattedNodeId}: metadata updated`);
                                } else {
                                    this.log.debug('<zwavews> Metadata updated');
                                }
                                if (nodeId) {
                                    this.scheduleTypeDetection(formattedNodeId, 'metadata updated', eventTyp.args);
                                }
                                break;

                            case 'node info received':
                                if (nodeId) {
                                    this.log.debug(`<zwavews> Node ${formattedNodeId}: node info received`);
                                } else {
                                    this.log.debug('<zwavews> Node info received');
                                }
                                break;

                            default:
                                if (this.config.newTypeEvent) {
                                    this.log.warn(`New type event ->> ${eventTyp.event}`);
                                    this.log.warn(JSON.stringify(messageObj));
                                }
                                break;
                        }
                        break;
                    }
                    default:
                        break;
                }
            }
        } catch (err) {
            this.log.error(err);
            this.log.error(`<zwavews> error message -->> ${message}`);
        } finally {
            release();
        }
    }

    /**
     * Ein Knoten hat das Z-Wave-Netz verlassen: seine Objekte bleiben, sind aber als gelöscht und
     * nicht erreichbar gekennzeichnet. Ohne Geräteobjekt geschieht nichts.
     *
     * @param {number} nodeId Knotennummer
     */
    async markNodeRemoved(nodeId) {
        const id = String(utils.formatNodeId(nodeId));
        const helper = this.helper;
        if (!helper || !(await this.getObjectAsync(id))) {
            return;
        }
        if (this.config.useEventInDesc) {
            await helper.updateDevice(id, {desc: constant.removedNodeText}, false);
        } else {
            await helper.updateDevice(id, {name: constant.removedNodeText}, true);
        }
        await helper.parse(`${id}.status`, 'dead', this.parseOptions);
        await helper.parse(`${id}.ready`, false, this.parseOptions);
        this.log.error(`Delete ${id}`);
    }

    /**
     * Ein neues Gerät bekommt die Nummer eines Geräts, das das Netz verlassen hat: dessen gekennzeichnete
     * Objekte löschen, damit das neue ganz neu angelegt wird.
     *
     * @param {number} nodeId Knotennummer aus "node added"
     */
    async dropMarkedNode(nodeId) {
        const id = String(utils.formatNodeId(nodeId));
        const obj = await this.getObjectAsync(id);
        if (obj && [obj.common.name, obj.common.desc].includes(constant.removedNodeText)) {
            await this.deleteNode(id);
        }
    }

    /**
     * Löscht alle Objekte eines Knotens und was der Adapter sich zu ihm gemerkt hat: bekommt ein neues Gerät
     * dieselbe Nummer, wird es ganz neu angelegt.
     *
     * @param {string} id Objekt-ID des Knotens, z.B. nodeID_007
     */
    async deleteNode(id) {
        delete this.nodeCache[id];
        for (const key of Object.keys(this.deviceCache)) {
            if (key === id || key.startsWith(`${id}.`)) {
                delete this.deviceCache[key];
            }
        }
        try {
            await this.delObjectAsync(id, {recursive: true});
        } catch (e) {
            this.log.error(`Objects of ${id} not deleted: ${e && e.message ? e.message : String(e)}`);
        }
    }

    /**
     * Führt fn in derselben Warteschlange (Mutex) wie messageParse aus, damit es sich nicht
     * mit einer gerade laufenden Nachricht verzahnt. Nie aus messageParse heraus aufrufen
     * (würde auf sich selbst warten).
     *
     * @param {() => Promise<void>} fn Die auszuführende Funktion
     */
    async runSerialized(fn) {
        const prev = this.messageParseMutex;
        const run = (async () => {
            try {
                await prev;
            } catch {
                // ignore
            }
            await fn();
        })();
        // vor dem ersten await eingereiht; die Warteschlange läuft auch weiter, wenn fn wirft
        this.messageParseMutex = run.catch(() => {});
        await run;
    }

    /**
     * Meldet das Anlernen als geschlossen, z.B. wenn die Verbindung zu Z-Wave JS weg ist.
     * Läuft im Mutex von messageParse: ein Event davor ist dann ganz verarbeitet, eines danach
     * zählt erst wieder nach dem nächsten Startzustand. Fehler werden nur geloggt.
     *
     * @param {string} reason Grund für info.inclusion_message
     */
    async closeInclusion(reason) {
        const controller = this.inclusionController;
        if (!controller) {
            return;
        }
        await this.runSerialized(async () => {
            try {
                await controller.close(reason);
            } catch (e) {
                this.log.error(`closeInclusion error: ${e && e.message ? e.message : String(e)}`);
            }
        });
    }

    /**
     * Ein Schreiben auf info.inclusion oder info.inclusion_pin, im Mutex von messageParse.
     * Fehler werden nur geloggt.
     *
     * @param {() => Promise<void>} fn Der Aufruf des InclusionControllers
     */
    async inclusionWrite(fn) {
        await this.runSerialized(async () => {
            try {
                await fn();
            } catch (e) {
                this.log.error(`inclusion error: ${e && e.message ? e.message : String(e)}`);
            }
        });
    }

    /**
     * Gibt ein Event an den InclusionController weiter. Nur aus messageParse aufrufen
     * (hält den Mutex schon). Fehler werden nur geloggt.
     *
     * @param {object} event Das Event (messageObj.event)
     */
    async inclusionEvent(event) {
        if (!this.inclusionController) {
            return;
        }
        try {
            await this.inclusionController.onEvent(event);
        } catch (e) {
            this.log.error(`inclusion event error: ${e && e.message ? e.message : String(e)}`);
        }
    }

    /**
     * Ein Knoten ist ausgelesen und seine Objekte sind angelegt. Nur aus messageParse aufrufen
     * (hält den Mutex schon). Fehler werden nur geloggt.
     *
     * @param {object} node Der Knoten (NodeState von Z-Wave JS)
     */
    async inclusionNodeReady(node) {
        if (!this.inclusionController) {
            return;
        }
        try {
            await this.inclusionController.status.onNodeReady(node);
        } catch (e) {
            this.log.error(`inclusion ready error: ${e && e.message ? e.message : String(e)}`);
        }
    }

    scheduleTypeDetection(nodeId, eventType, args) {
        if (!nodeId) {
            return;
        }

        const cacheEntry = this.nodeCache?.[nodeId];
        const node = cacheEntry?.nodeData;
        if (!node) {
            this.helper?.adapter?.extendObjectAsync(nodeId, { native: { typeDetectorStatus: 'stale' } })
                .catch(error => this.log.error(`Cannot mark stale type detection for node ${nodeId}: ${error}`));
            return;
        }
        if (node && Array.isArray(node.values)) {
            const candidates = Array.isArray(args) ? args : [args];
            const value = candidates.find(candidate =>
                candidate && typeof candidate === 'object' && Number.isInteger(candidate.commandClass) &&
                candidate.property !== undefined);

            if (value) {
                const matches = existing => existing.commandClass === value.commandClass &&
                    (existing.endpoint ?? 0) === (value.endpoint ?? 0) &&
                    existing.property === value.property &&
                    existing.propertyKey === value.propertyKey;

                if (eventType === 'value removed') {
                    if (!node.values.some(matches)) {
                        cacheEntry.typeDetectionStale = true;
                    }
                    node.values = node.values.filter(existing => !matches(existing));
                } else {
                    const index = node.values.findIndex(existing => matches(existing));
                    if (index >= 0) {
                        const updatedValue = {...node.values[index], ...value};
                        const metadataFrom = candidate => Object.fromEntries(VALUE_METADATA_FIELDS
                            .filter(key => Object.hasOwn(candidate, key))
                            .map(key => [key, candidate[key]]));
                        const topLevelMetadata = metadataFrom(value);
                        let separateMetadata = {};
                        if (eventType === 'metadata updated') {
                            const metadata = candidates.find(candidate =>
                                candidate && typeof candidate === 'object' &&
                                !Number.isInteger(candidate.commandClass) &&
                                VALUE_METADATA_FIELDS.some(key =>
                                    Object.hasOwn(candidate, key) ||
                                    (candidate.metadata && Object.hasOwn(candidate.metadata, key))));
                            if (metadata) {
                                separateMetadata = { ...metadataFrom(metadata), ...metadata.metadata };
                            }
                            if (!Object.keys(topLevelMetadata).length &&
                                !Object.keys(value.metadata ?? {}).length && !Object.keys(separateMetadata).length) {
                                cacheEntry.typeDetectionStale = true;
                            }
                        }
                        if (node.values[index].metadata || value.metadata ||
                            Object.keys(topLevelMetadata).length || Object.keys(separateMetadata).length) {
                            updatedValue.metadata = {
                                ...(node.values[index].metadata ?? {}),
                                ...topLevelMetadata,
                                ...value.metadata,
                                ...separateMetadata,
                            };
                        }
                        node.values[index] = updatedValue;
                    } else if (eventType === 'value added') {
                        node.values.push(value);
                    } else {
                        cacheEntry.typeDetectionStale = true;
                    }
                }
            } else {
                cacheEntry.typeDetectionStale = true;
            }
        } else {
            cacheEntry.typeDetectionStale = true;
        }

        if (this.typeDetectionTimers[nodeId]) {
            clearTimeout(this.typeDetectionTimers[nodeId]);
        }
        this.typeDetectionTimers[nodeId] = setTimeout(() => {
            delete this.typeDetectionTimers[nodeId];
            this.runSerialized(async () => {
                const entry = this.nodeCache?.[nodeId];
                if (!entry?.nodeData || !this.helper) {
                    return;
                }
                if (entry.typeDetectionStale) {
                    await this.extendObjectAsync(nodeId, { native: { typeDetectorStatus: 'stale' } });
                    return;
                }
                await this.helper.refreshTypeDetection(nodeId, entry.nodeData);
            }).catch(error =>
                this.log.error(`Cannot refresh type detection for node ${nodeId}: ${error}`));
        }, 250);
    }

    /**
     * Ein Schritt des RemovalControllers (Befehl, Frist), im Mutex von messageParse. Fehler werden nur geloggt.
     *
     * @param {() => Promise<void>} fn Der Aufruf des RemovalControllers
     */
    async removalRun(fn) {
        await this.runSerialized(async () => {
            try {
                await fn();
            } catch (e) {
                this.log.error(`removal error: ${e && e.message ? e.message : String(e)}`);
            }
        });
    }

    /** Die Verbindung zu Z-Wave JS ist weg, oder der Adapter startet bzw. stoppt: ein Entfernen ist damit zu Ende. */
    async closeRemoval() {
        const removal = this.removalController;
        if (removal) {
            await this.removalRun(() => removal.close());
        }
    }

    /**
     * Gibt ein Event an den RemovalController weiter. Nur aus messageParse aufrufen
     * (hält den Mutex schon). Fehler werden nur geloggt.
     *
     * @param {object} event Das Event (messageObj.event)
     */
    async removalEvent(event) {
        if (!this.removalController) {
            return;
        }
        try {
            await this.removalController.onEvent(event);
        } catch (e) {
            this.log.error(`removal event error: ${e && e.message ? e.message : String(e)}`);
        }
    }

    async onUnload(callback) {
        try {
            for (const timer of Object.values(this.typeDetectionTimers ?? {})) {
                clearTimeout(timer);
            }
            this.typeDetectionTimers = {};
            if (this.removalController) {
                try {
                    this.removalController.stopOnUnload();
                } catch (e) {
                    this.log.error(e);
                }
            }

            if (this.inclusionController) {
                try {
                    // ein selbst geöffnetes Anlernen bei Z-Wave JS beenden, solange die Verbindung noch steht
                    this.inclusionController.stopOnUnload();
                } catch (e) {
                    this.log.error(e);
                }
            }

            if (this.websocketController) {
                try {
                    await this.websocketController.allTimerClear();
                    this.websocketController.closeConnection();
                } catch (e) {
                    this.log.error(e);
                }
            }

            try {
                if (this.statesController) {
                    await this.statesController.setAllAvailableToFalse();
                }
            } catch (e) {
                this.log.error(e);
            }

            await this.closeInclusion('adapter stopped');
            if (this.inclusionController) {
                this.inclusionController.allTimerClear();
            }
            await this.closeRemoval();
            if (this.removalController) {
                this.removalController.allTimerClear();
            }

            this.setStateChanged('info.connection', false, true);
            this.setStateChanged('info.zwave_gateway_status', false, true);
        } finally {
            callback();
        }
    }


    async onStateChange(id, state) {
        // Anlernen: auch bevor alle Knoten angelegt sind (sonst bliebe der Schalter unbestätigt)
        const inclusion = this.inclusionController;
        if (state && state.ack === false && inclusion) {
            if (id === `${this.namespace}.info.inclusion`) {
                await this.inclusionWrite(() => inclusion.onInclusionWrite(state.val));
                return;
            }
            if (id === `${this.namespace}.info.inclusion_pin`) {
                await this.inclusionWrite(() => inclusion.onPinWrite(state.val));
                return;
            }
            if (id === `${this.namespace}.info.inclusion_security`) {
                await this.inclusionWrite(() => inclusion.onSecurityWrite(state.val));
                return;
            }
        }

        if (!this.allNodesCreated) {
            return;
        }

        if (state && state.ack === false) {
            if (id.endsWith('info.debugId')) {
                this.setStateChanged(id, state.val, true);
                return;
            }

            if (id.endsWith('.reInterview')) {
                if (state.val === true) {
                    const m = id.match(/nodeID_0*(\d+)/i);
                    if (!m) {
                        this.log.warn(`<zwavews> Could not extract nodeId from reInterview state id: ${id}`);
                        return;
                    }
                    const nodeId = Number(m[1]);
                    const message = {
                        messageId: utils.genMessageId(),
                        command: 'node.refresh_info',
                        nodeId,
                    };

                    const sendMessageAllowed = await this.getStateAsync('info.sendMessageAllowed');

                    if (sendMessageAllowed && sendMessageAllowed.val === true) {
                        if (this.websocketController) {
                            this.websocketController.send(JSON.stringify(message));
                            this.log.info(`Re-interview triggered for node ${nodeId} via state button`);
                        } else {
                            this.log.warn('<zwavews> websocketController not initialised, cannot send re-interview.');
                        }
                    }

                    this.setStateChanged('info.debugmessages', JSON.stringify(message), true);
                }

                // Always reset the button to false
                await this.setStateChangedAsync(id, false, true);
                return;
            }

            const obj = await this.getObjectAsync(id);
            if (obj) {
                if (obj.common?.write === false) {
                    this.log.warn(`<zwavews> Refusing write to read-only state ${id}`);
                    return;
                }
                const nativeObj = obj.native || {};

                const m = id.match(/nodeID_0*(\d+)/i);
                if (!m) {
                    this.log.warn(`<zwavews> Could not extract nodeId from state id: ${id}`);
                    return;
                }
                const nodeId = Number(m[1]);
                const valueId = nativeObj.valueId;
                const cachedValue = valueId
                    ? this.nodeCache?.[String(utils.formatNodeId(nodeId))]?.nodeData?.values?.find(value =>
                        value.commandClass === valueId.commandClass &&
                        (value.endpoint ?? 0) === (valueId.endpoint ?? 0) &&
                        value.property === valueId.property && value.propertyKey === valueId.propertyKey)
                    : undefined;
                if (cachedValue && (cachedValue.metadata?.writeable ?? cachedValue.writeable) !== true) {
                    this.log.warn(`<zwavews> Refusing write to state ${id} without writable device metadata`);
                    return;
                }

                const message = {
                    messageId: utils.genMessageId(),
                    command: 'node.set_value',
                    nodeId,
                    valueId: nativeObj.valueId,
                    value: state.val,
                };

                const sendMessageAllowed = await this.getStateAsync('info.sendMessageAllowed');

                if (sendMessageAllowed && sendMessageAllowed.val === true) {
                    if (this.websocketController) {
                        this.websocketController.send(JSON.stringify(message));
                    } else {
                        this.log.warn('<zwavews> websocketController not initialised, cannot send message.');
                    }
                }

                this.setStateChanged('info.debugmessages', JSON.stringify(message), true);
                this.log.debug(`<zwavews> message onStateChange ${JSON.stringify(message)}`);
            }
        }
    }
}

if (require.main !== module) {
    module.exports = (options) => new zwavews(options);
} else {
    new zwavews();
}
